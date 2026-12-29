import { randomUUID } from "node:crypto";
import type { Group, Step } from "./group-store";
import { GroupService, GroupError, fingerprint, type Input } from "./group-service";
import type { RunSnapshot, StartRunInput } from "./kernel";
import { classifyStartFailure } from "./run-reconciler";
import { parseStartRequest, serializeStartRequest } from "./start-request";

interface Host {
  start(request: StartRunInput): Promise<RunSnapshot>;
  attach(snapshot: RunSnapshot, taskId: string): void;
  stop(taskId: string): Promise<void>;
  closed(): boolean;
  now(): number;
}

/** group_attempts is the durable dispatch queue. Never enqueue the same
 * request on the foreground bubble dispatcher or its receipt loop. */
export class GroupLoop {
  private readonly inflight = new Set<string>();
  constructor(private readonly service: GroupService, private readonly host: Host) {}
  private get db() { return this.service.db; }
  private get store() { return this.service.store; }

  private phase(g: Group, phase: string): void {
    if (g.phase === phase) return;
    this.db.write("UPDATE task_groups SET phase=?,version=version+1,updated_at=? WHERE id=?",phase,this.service.stamp(),g.id);
    g.phase = phase;
  }

  private prepare(g: Group, s: Step, prompt?: string): string {
    const id = "gt-"+randomUUID();
    const spec = JSON.parse(s.spec_json);
    const goal = JSON.parse(g.plan_json).goal;
    const request: StartRunInput = {
      chainId:id, clientRequestId:id, executorId:s.executor_id,
      task:prompt ?? ["请独立完成下面的步骤，直接返回结论和来源。不要写入、外发或委派工作。",
        "总体目标："+goal,"本步要求："+spec.instruction].join("\n"),
    };
    const at = this.service.stamp();
    this.store.insertTask({id,chain_id:id,title:spec.instruction.slice(0,80),origin_bubble_id:g.origin_bubble_id,
      status:"running",status_line:"排队中",run_id:null,start_request:serializeStartRequest(request)});
    this.db.write(`INSERT INTO group_attempts(group_id,step_key,attempt_no,task_id,executor_id,spec_snapshot_json,created_at)
      VALUES(?,?,?,?,?,?,?)`,g.id,s.step_key,s.current_no+1,id,s.executor_id,s.spec_json,at);
    this.db.write("UPDATE group_steps SET current_no=current_no+1 WHERE group_id=? AND step_key=?",g.id,s.step_key);
    return id;
  }

  action(id: string, body: Input): void {
    const key = body.client_request_id;
    if (typeof key !== "string" || !key || key.length>128) throw new GroupError("请求编号无效");
    this.store.transaction(() => {
      const hash = fingerprint(body);
      const old = this.db.all<{payload_hash:string}>("SELECT payload_hash FROM group_actions WHERE group_id=? AND client_request_id=?",id,key)[0];
      if (old) {
        if (old.payload_hash !== hash) throw new GroupError("操作编号冲突",409);
        return;
      }
      const g = this.db.all<Group>("SELECT * FROM task_groups WHERE id=?",id)[0];
      if (!g) throw new GroupError("找不到任务",404);
      if (g.version !== body.expected_version || !["running","needs_decision","synthesizing"].includes(g.phase)) {
        throw new GroupError("任务已变化，请刷新",409);
      }
      const steps = this.db.steps(id);
      const op = body.action;
      if (op === "stop") {
        this.db.write("UPDATE task_groups SET stop_requested_at=? WHERE id=?",this.service.stamp(),id);
        this.phase(g,"stopping");
      } else if (op === "retry") {
        const s = steps.find(s=>s.step_key===body.step_key);
        if (!s || this.service.result(s).state !== "failed" || s.task_id !== body.expected_task_id) throw new GroupError("步骤已变化",409);
        if (steps.reduce((n,t)=>n+t.current_no,0)>=7) throw new GroupError("已达到重试预算");
        this.prepare(g,s);
        this.phase(g,"running");
      } else throw new GroupError("未知操作");
      this.db.write("UPDATE task_groups SET version=version+1 WHERE id=?",id);
      this.db.write("INSERT INTO group_actions VALUES(?,?,?,?,?,?,?,?)",id,key,randomUUID(),"user",op,hash,"{}",this.service.stamp());
    });
    this.tick();
  }

  tick(): void {
    if (this.host.closed()) return;
    const groups = this.db.groups().filter(g=>!["stopped","delivered","partial"].includes(g.phase));
    for (const g of groups) this.store.transaction(() => {
      const steps = this.db.steps(g.id);
      if (g.stop_requested_at) return;
      for (const s of steps) if (s.step_key !== "__summary" && !s.task_id) this.prepare(g,s);
      if (steps.some(s=>this.service.result(s).state==="failed")) this.phase(g,"needs_decision");
    });
    const rows = groups.flatMap(g=>this.db.steps(g.id).filter(s=>s.task_id).map(s=>({g,s})));
    const active = rows.filter(({s})=>s.dispatch !== "queued" && ["waiting","running","checking"].includes(this.service.result(s).state));
    for (const {g,s} of rows) {
      const id = s.task_id!;
      if (this.inflight.has(id)) continue;
      const task = this.store.task(id)!;
      if (g.stop_requested_at) {
        if (s.dispatch === "queued") {
          this.store.updateTask(id,{status:"stopped"});
          this.db.write("UPDATE group_attempts SET dispatch='cancelled' WHERE task_id=?",id);
          continue;
        }
        if (task.run_id && task.status === "running") {
          void this.host.stop(id).catch(() => undefined);
          continue;
        }
      }
      if (task.run_id || task.status !== "running" || s.retry_at>this.host.now()) continue;
      if (s.dispatch === "queued") {
        if (active.length>=4 || active.filter(a=>a.g.id===g.id).length>=2 || active.some(a=>a.s.executor_id===s.executor_id)) continue;
        active.push({g,s});
      }
      const request = parseStartRequest(task.start_request!);
      if (!request) continue;
      this.inflight.add(id);
      this.db.write("UPDATE group_attempts SET dispatch='checking',checks=checks+1 WHERE task_id=?",id);
      void this.dispatch(g,s,request).catch(error=>console.error("group dispatch failed",error))
        .finally(()=>this.inflight.delete(id));
    }
    for (const g of groups) if (g.stop_requested_at && !this.db.steps(g.id).some(s=>{
      const task = s.task_id && this.store.task(s.task_id);
      return task && ["running","stopping"].includes(task.status);
    })) this.phase(g,"stopped");
  }

  private async dispatch(g: Group, s: Step, request: StartRunInput): Promise<void> {
    const id = s.task_id!;
    let run: RunSnapshot;
    try {
      run = await this.host.start(request);
    } catch (error) {
      if (this.host.closed()) return;
      const failure = classifyStartFailure({error,alreadySubmitted:s.checks>0,hasLocalRun:false});
      this.store.transaction(()=>{
        if (failure==="rejected" && !s.checks) {
          this.db.write("UPDATE group_attempts SET dispatch='rejected' WHERE task_id=?",id);
          this.store.updateTask(id,{status:"failed",status_line:"启动失败"});
        } else {
          this.db.write("UPDATE group_attempts SET retry_at=? WHERE task_id=?",this.host.now()+Math.min(60000,1000*2**s.checks),id);
        }
      });
      return;
    }
    if (this.host.closed()) return;
    if (run.executor_id !== request.executorId || run.chain_id !== request.chainId) throw new Error("group run identity mismatch");
    this.store.transaction(()=>{
      this.host.attach(run,id);
      this.store.updateTask(id,{run_id:run.run_id,status_line:"执行中"});
      this.db.write("UPDATE group_attempts SET dispatch='accepted' WHERE task_id=?",id);
    });
    const fresh = this.db.all<Group>("SELECT * FROM task_groups WHERE id=?",g.id)[0];
    if (fresh.stop_requested_at) await this.host.stop(id);
  }
}
