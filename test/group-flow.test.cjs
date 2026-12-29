const {it} = require("node:test");
const assert = require("node:assert/strict");
const {mkdtempSync} = require("node:fs");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {PersonalAgent} = require("../dist/agent");
const flush = () => new Promise(r=>setImmediate(r));
const plan = {conversation_id:"c-demo",client_request_id:"create",executor_id:"a",goal:"报告",
  steps:[{executor_id:"a",instruction:"统计"},{executor_id:"b",instruction:"核查"}]};
async function fixture(t) {
  let time = Date.now();
  const dataDir = mkdtempSync(join(tmpdir(),"group-"));
  const starts=[], runs=[], items=new Map();
  const kernel = {
    async listExecutors(){return ["a","b"].map(id=>({id,label:id,interactive:true,cancel:true}));},
    async startRun(req){
      starts.push(req);
      const found=runs.find(r=>r.chain_id===req.chainId);
      if(found) return found;
      const r={run_id:"r"+runs.length,chain_id:req.chainId,executor_id:req.executorId,status:"running",questions:[]};
      runs.push(r);
      return r;
    },
    async stopRun(id){return Object.assign(await this.getRun(id),{status:"cancelled"});},
    async getRun(id){return runs.find(r=>r.run_id===id);},
    async listItems(id,after){const list=items.get(id)||[];return {items:list.slice(after),cursor:list.length};},
    async listThreadActivities(){return {items:[]};}
  };
  let agent;
  async function restart(){
    agent?.close();
    agent=new PersonalAgent({dataDir,kernel,now:()=>new Date(time)});
    await agent.start();await flush();
  }
  await restart();
  t.after(()=>agent.close());
  return {kernel,starts,runs,items,restart,get agent(){return agent;},advance(){time+=120000;},
    async poll(){await flush();await agent.poll();await flush();},
    group(){return agent.snapshot().task_groups[0];},
    action(action,i=0){const g=this.group(),s=g.steps[i];agent.groupAction(g.id,{action,step_key:s.key,
      client_request_id:action+g.version,expected_version:g.version,expected_task_id:s.task_id});},
    finish(i,text){Object.assign(runs[i],{status:"completed",summary:text,result_kind:text?"message":"empty"});}
  };
}
it("dispatches independent chains before either returns and stops both",async t=>{
  const f=await fixture(t);
  const start=f.kernel.startRun.bind(f.kernel);
  let release;
  const barrier=new Promise(r=>release=r);
  f.kernel.startRun=async req=>{const run=await start(req);await barrier;return run};
  const id=f.agent.createGroup(plan);
  assert.equal(f.agent.createGroup(plan),id);
  await flush();
  assert.equal(f.starts.length,2);
  assert.notEqual(f.starts[0].chainId,f.starts[1].chainId);
  assert.equal(f.starts[0].clientTools,undefined);
  f.action("stop");
  release();await f.poll();await f.poll();
  assert.equal(f.group().phase,"stopped");
  assert.ok(f.runs.every(r=>r.status==="cancelled"));
});
it("replays an uncertain start after restart using the identical request",async t=>{
  const f=await fixture(t);
  const start=f.kernel.startRun.bind(f.kernel);
  let first=true;
  f.kernel.startRun=async req=>{const run=await start(req);if(first){first=false;throw Error("lost");}return run;};
  f.agent.createGroup(plan);await flush();f.advance();await f.restart();
  assert.equal(f.starts.length,3);
  assert.deepEqual(f.starts[2],f.starts[0]);
  assert.equal(f.runs.length,2);
});
