export const centerHtml = `
<dialog id="work-center" aria-label="工作中心">
  <div class="wc-head"><strong>工作中心</strong><button class="quiet" type="button" id="wc-close" aria-label="关闭工作中心">×</button></div>
  <input id="wc-search" type="search" placeholder="查找目标、步骤、执行器或会话" aria-label="搜索工作"/>
  <div id="wc-tabs"></div>
  <details id="wc-stats"><summary>协作统计</summary><div role="status" id="wc-metrics"></div></details>
  <div id="wc-list"></div>
</dialog>
<dialog id="receive-dialog" aria-label="恢复协作任务">
  <form><p></p><label>接收会话<select required></select></label>
    <p>确认后将在所选会话显示任务并恢复派发。</p>
    <div role="alert"></div><button type="button">取消</button><button class="wc-primary" type="submit">确认恢复</button>
  </form>
</dialog>
<dialog id="control-dialog" aria-label="调整步骤">
  <form id="control-form">
    <div class="wc-head"><strong></strong><button type="button" class="quiet" id="control-close" aria-label="关闭调整">×</button></div>
    <p id="control-origin"></p>
    <label>执行器<select name="target" required></select></label>
    <label><span id="control-label"></span><textarea name="instruction" rows="5" required maxlength="2000"></textarea></label>
    <p id="control-help"></p><p role="alert"></p>
    <button class="wc-primary" type="submit">确认</button>
  </form>
</dialog>`;

export const centerCss = `
  #work-center,#receive-dialog,#control-dialog {color:var(--ink);background:var(--elevated);border:1px solid var(--line);padding:22px;
    width:min(92vw,640px);max-height:85vh;border-radius:18px;box-shadow:var(--shadow-pop);overflow:auto}
  #wc-count {font-size:12px;color:var(--warn)}
  #control-dialog {width:min(92vw,460px)}
  #work-center::backdrop,#control-dialog::backdrop {background:#12162055}
  .wc-head,#wc-tabs,.wc-entry>span {display:flex;align-items:center;gap:9px;flex-wrap:wrap}
  .wc-head {justify-content:space-between;font-size:18px}
  #wc-search,#control-form textarea,#control-form select {height:auto;box-sizing:border-box;display:block;width:100%;background:var(--bg);color:var(--ink);padding:10px;
    border:1px solid var(--line);font:inherit;border-radius:10px;margin:8px 0 16px}
  #wc-tabs button,.wc-primary {font:inherit;padding:6px 12px;background:var(--wash);color:var(--ink);border-radius:16px}
  #wc-tabs button[aria-pressed=true],.wc-primary {background:var(--ink);color:var(--bg)}
  .wc-entry {height:auto;min-height:74px;border-radius:0;white-space:normal;display:block;width:100%;text-align:left;color:var(--ink);padding:15px 8px;border-top:1px solid var(--line);background:transparent;overflow-wrap:anywhere}
  .wc-entry:hover,.wc-entry:focus {background:var(--wash)}
  .wc-entry b {display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-bottom:6px}
  .wc-entry small,#control-form p {color:var(--muted);font-size:13px}
  .wc-entry i {font-size:12px;color:var(--live);font-style:normal}
  .wc-entry i.attn,#control-form [role=alert] {color:var(--warn)}
  #wc-stats {margin-top:12px;color:var(--muted);font-size:13px}
  #wc-stats summary {cursor:pointer}
  #wc-metrics {background:var(--wash);padding:10px;margin-top:8px;line-height:1.8;border-radius:10px}
  #wc-list {margin-top:15px;max-height:52vh;overflow:auto}
  .group-card .quiet {padding:5px 8px;margin:3px 3px 0 0;background:var(--wash);border-radius:8px}
  .group-card .control-note {display:block;margin-top:4px;color:var(--live)}
  .group-card:focus {outline:2px solid var(--live);outline-offset:2px}
`;

export const centerScript = `
  const center=document.querySelector("#work-center");
  const centerList=document.querySelector("#wc-list");
  const findWork=document.querySelector("#wc-search");
  const tabs=document.querySelector("#wc-tabs");
  const statsPanel=document.querySelector("#wc-stats");
  let metricsGeneration=0;
  statsPanel.ontoggle=async()=>{
    const generation=++metricsGeneration;
    if(!statsPanel.open)return;
    const area=document.querySelector("#wc-metrics");
    area.textContent="正在读取…";
    try {
      const res=await fetch("/api/task-groups/diagnostics",{cache:"no-store"});
      if(!res.ok)throw new Error();
      const m=await res.json();
      if(generation!==metricsGeneration)return;
      const ratio=n=>m.approved ? "（"+Math.round(n*100/m.approved)+"%）" : "";
      area.textContent="累计确认 "+m.approved+" 组 · 完整交付 "+m.delivered+ratio(m.delivered)+
        " · 部分交付 "+m.partial+ratio(m.partial)+" · 已停止 "+m.stopped+
        " · 干预 "+m.interventions+" 次 · 主助手分析 "+m.impact_calls+" 次 · 后续尝试启动 "+m.extra_runs+" 次 · 重复运行 "+m.duplicate_runs+" · 错误路由 "+m.wrong_conversation+" · 交付耗时 P95 "+
        (m.p95_ms===null?"暂无数据":Math.ceil(m.p95_ms/1000)+" 秒");
    }catch{if(generation===metricsGeneration)area.textContent="暂时无法读取统计，请重新展开。";}
  };
  center.addEventListener("close",()=>{statsPanel.open=false});
  let workFilter="all";
  function centerRows(state){
    const rows=[];
    const title=id=>state.conversations?.find(c=>c.id===id)?.title;
    const label=id=>state.executors.find(e=>e.id===id)?.label || id;
    for(const group of state.task_groups || []){
      if(group.missing_origin){
        rows.push({category:"attention",status:"选择接收会话",conversation:"",group:group.id,at:group.updated_at,goal:group.goal,text:"",info:"原消息不可用，已暂停派发"});
        continue;
      }
      if(!title(group.conversation_id))continue;
      const steps=group.steps.filter(s=>s.key!=="__summary");
      const waiting=group.steps.some(s=>s.state==="waiting")&&!group.holds_user;
      const pending=steps.some(s=>s.pending);
      const phase=group.phase;
      const outbound=(group.outbound||[]).some(item=>item.state==="awaiting"||item.state==="failed");
      const status=group.gate?"等你决定":outbound?"等你确认发送":group.unread&&["partial","delivered"].includes(phase)?"新交付":group.stale?"来源有更新":group.review?"待复核":group.steps.some(s=>s.offline)?"执行器离线":waiting?"等你回复":group.holds_user?"协调中":pending?"核对操作":({awaiting_approval:"待确认",running:"执行中",needs_decision:"需处理",synthesizing:"汇总中",delivered:"已交付",partial:"部分交付",stopped:"已停止",stopping:"停止中"})[phase];
      const category=group.gate||outbound||waiting||group.steps.some(s=>s.offline)||phase==="awaiting_approval"||(!group.holds_user&&phase==="needs_decision")?"attention":
        ["delivered","partial","stopped"].includes(phase)?"done":"active";
      rows.push({category,status,conversation:group.conversation_id,group:group.id,at:group.updated_at,goal:group.goal,
        text:group.steps.map(s=>s.instruction).join(" "),info:steps.filter(s=>s.state==="ready").length+"/"+steps.length+" · "+[...new Set(group.steps.map(s=>label(s.executor_id)))].join(" / ")});
    }
    for(const task of state.tasks || []){
      const origin=state.bubbles.find(b=>b.id===task.origin_bubble_id);
      if(!origin || !title(origin.conversation_id))continue;
      const waiting=state.cards.some(c=>c.run_id===task.run_id && c.status==="open");
      rows.push({category:waiting||task.status==="failed"?"attention":["running","stopping"].includes(task.status)?"active":"done",
        status:task.status_line?.slice(0,40)||task.status,conversation:origin.conversation_id,at:origin.created_at,goal:task.title,task:task.id,info:"后台任务"});
    }
    for(const card of state.cards || []){
      if(card.status!=="open" || !["question","send"].includes(card.type))continue;
      if(card.run_id && ((state.tasks||[]).some(t=>t.run_id===card.run_id)||(state.task_groups||[]).some(g=>g.steps.some(s=>s.run_id===card.run_id))))continue;
      const bubble=state.bubbles.find(b=>b.id===card.bubble_id);
      if(!bubble || !title(bubble.conversation_id))continue;
      rows.push({category:"attention",status:card.type==="send"?"待发送确认":"等你回复",conversation:bubble.conversation_id,at:bubble.created_at,goal:bubble.body||"待处理事项",card:card.id,info:"对话"});
    }
    return rows.map(r=>({...r,title:title(r.conversation)||"待恢复"})).sort((a,b)=>(b.at||"").localeCompare(a.at||""));
  }
  const groupReadPending=new Set();
  function paintWork(state){
    const rows=centerRows(state);
    const count=kind=>rows.filter(r=>kind==="all"||r.category===kind).length;
    const unread=(state.task_groups||[]).filter(g=>g.unread && ["delivered","partial"].includes(g.phase));
    document.querySelector("#wc-count").textContent=count("attention")||(unread.length?"新 "+unread.length:"");
    for(const g of unread)if(view.kind==="chat"&&view.id===g.conversation_id&&!document.hidden&&!center.open&&!groupReadPending.has(g.id)){
      groupReadPending.add(g.id);
      post("/api/task-groups/"+g.id+"/actions",JSON.stringify({action:"seen",expected_version:g.version,client_request_id:crypto.randomUUID()}))
        .catch(()=>{}).finally(()=>groupReadPending.delete(g.id));
    }
    if(!center.open)return;
    const tabHtml=Object.entries({all:"全部",attention:"待我处理",active:"工作中",done:"已结束"}).map(([kind,text])=>
      '<button type="button" data-filter="'+kind+'" aria-pressed="'+(workFilter===kind)+'">'+text+' '+count(kind)+'</button>').join("");
    if(tabs.innerHTML!==tabHtml)tabs.innerHTML=tabHtml;
    const needle=findWork.value.trim().toLowerCase();
    const html=rows.filter(r=>(workFilter==="all"||r.category===workFilter)&&[r.title,r.goal,r.info,r.text].join(" ").toLowerCase().includes(needle)).map(r=>
      '<button class="wc-entry" type="button" data-conversation="'+escapeAttr(r.conversation)+'" data-group="'+escapeAttr(r.group||"")+'" data-task="'+escapeAttr(r.task||"")+'" data-card-id="'+escapeAttr(r.card||"")+'"><b>'+escapeText(r.goal)+'</b><span><i class="'+(r.category==="attention"?"attn":"")+'">'+escapeText(r.status)+'</i><small>'+escapeText(r.info+(r.goal===r.title?"":" · "+r.title))+'</small></span></button>').join("")||'<p>没有匹配的工作</p>';
    if(centerList.dataset.html!==html){centerList.innerHTML=html;centerList.dataset.html=html;}
  }
  document.querySelector("#wc-open").onclick=()=>{if(!lastState)return;center.showModal();paintWork(lastState);findWork.focus()};
  document.querySelector("#wc-close").onclick=()=>center.close();
  findWork.oninput=()=>paintWork(lastState);
  tabs.onclick=e=>{if(e.target.dataset.filter){workFilter=e.target.dataset.filter;paintWork(lastState)}};
  centerList.onclick=async e=>{
    const entry=e.target.closest(".wc-entry");if(!entry)return;
    const {conversation:id,group,task,cardId}=entry.dataset;
    if(!id && group){
      const g=lastState.task_groups.find(item=>item.id===group && item.missing_origin);
      const targets=lastState.conversations.filter(c=>!c.archived);
      if(!g||!targets.length)return;
      const dialog=document.querySelector("#receive-dialog");
      const form=dialog.querySelector("form"), select=form.querySelector("select");
      form.querySelector("p").textContent=g.goal;
      form.querySelector("[role=alert]").textContent="";
      select.innerHTML='<option value="">请选择接收会话</option>'+targets.map(c=>'<option value="'+escapeAttr(c.id)+'">'+escapeText(c.title||c.id)+'</option>').join("");
      form.querySelector("button").onclick=()=>dialog.close();
      const key=crypto.randomUUID();
      form.onsubmit=async event=>{
        event.preventDefault();
        const target=targets.find(c=>c.id===select.value);
        if(!target)return;
        try{
          await post("/api/task-groups/"+group+"/actions",JSON.stringify({action:"rebind",expected_version:g.version,client_request_id:key,conversation_id:target.id}));
          dialog.close();center.close();await update();await openChat(target.id,false);
        }catch(err){form.querySelector("[role=alert]").textContent=err.message;}
      };
      dialog.showModal();
      return;
    }
    center.close();
    await openChat(id,false);
    if(view.id!==id)return;
    const node=group?chat.querySelector('[data-group-id="'+CSS.escape(group)+'"]'):task?chat.querySelector('[data-task-id="'+CSS.escape(task)+'"]'):chat.querySelector('[data-card="'+CSS.escape(cardId)+'"]');
    if(node){node.tabIndex=-1;node.focus({preventScroll:true});node.scrollIntoView({block:"center"});}
  };
  const control=document.querySelector("#control-dialog");
  const controlForm=document.querySelector("#control-form");
  let command;
  document.querySelector("#control-close").onclick=()=>control.close();
  function openControl(g,s,op){
    if(!s)return;
    const steer=op==="steer", follow=op==="follow_up", summary=s.key==="__summary";
    command={group:g.id,action:op,expected_version:g.version,expected_task_id:s.task_id,expected_run_id:s.run_id,step_key:s.key,client_request_id:crypto.randomUUID()};
    controlForm.querySelector("strong").textContent=summary?"改投汇总":follow?"跟进已完成步骤":steer?"追加要求":"改投或返工";
    document.querySelector("#control-origin").textContent=g.goal+" · "+(summary?"汇总":"第 "+(g.steps.indexOf(s)+1)+" 步 · "+s.instruction.slice(0,140));
    const select=controlForm.elements.target;
    select.innerHTML=lastState.executors.filter(e=>e.interactive && (!summary||e.id!==s.executor_id)).map(e=>'<option value="'+escapeAttr(e.id)+'">'+escapeText(e.label+" · "+e.id)+'</option>').join("");
    if(!summary)select.value=s.executor_id;
    select.disabled=steer||follow;
    select.closest("label").hidden=follow;
    controlForm.elements.instruction.closest("label").hidden=summary;
    controlForm.elements.instruction.disabled=summary;
    document.querySelector("#control-label").textContent=steer||follow?"补充内容":"新尝试的完整指令";
    controlForm.elements.instruction.value=summary||steer||follow?"":s.instruction;
    document.querySelector("#control-help").textContent=summary?"确认后会将目标、各步说明和可用结果发给新的汇总执行器。请核实它有权查看这些资料。":follow?"新尝试会带上总目标、原来的要求和上次结果（只作资料）。同一执行器支持续接时沿用原会话。旧结果不再用于汇总。":steer?(s.executor_id==="dsh"||lastState.executors.find(e=>e.id===s.executor_id)?.label==="DSH"?"DSH 会在本轮结束后用初稿和追加要求执行一次修订，消耗一次尝试。汇总只使用修订版。":"只发送给正在执行这一步的会话。"):
      "新尝试会带上总目标、上面的指令，以及原来的要求和已有结果（只作资料）。换执行器时不沿用原会话。运行中的步骤会先请求停止；不支持取消时等待结束。旧结果不再用于汇总。";
    controlForm.querySelector("[role=alert]").textContent="";
    controlForm.querySelector("[type=submit]").textContent=summary?"确认改投汇总":follow?"发送跟进":steer?"发送追加":"确认改投或返工";
    control.showModal();
  }
  controlForm.onsubmit=async e=>{
    e.preventDefault();
    const submit=controlForm.querySelector("[type=submit]");
    if(submit.disabled)return;
    submit.disabled=true;
    try{
      await post("/api/task-groups/"+command.group+"/actions",JSON.stringify({...command,text:controlForm.elements.instruction.value,executor_id:controlForm.elements.target.value}));
      control.close();await update();
    }catch(error){controlForm.querySelector("[role=alert]").textContent=error.message;}
    finally{submit.disabled=false;}
  };
  function stepControls(g,s,action,label){
    if(s.key==="__summary")return ((g.phase==="needs_decision" && s.state==="failed") || (g.phase==="synthesizing" && s.offline)) &&
      lastState.executors.some(e=>e.interactive && e.id!==s.executor_id)?action("reroute","改投汇总",s.key):"";
    const c=s.control;
    const note=c?'<small class="control-note">'+(c.kind==="replan"?"调整目标":c.kind==="exclude"?"停止并排除":c.kind==="revision"?"追加修订":c.kind==="steer"?"追加要求":"改投至 "+label(c.executor_id))+" · "+({pending:"等待提交",checking:"核对中",draining:"等待旧任务结束",delivered:"已受理",revised:"已安排修订",rejected:"未受理",discarded:"已取消"})[c.state]+'</small>':"";
    const follow=s.state==="ready" && ["running","needs_decision","synthesizing"].includes(g.phase) && s.task_id && !s.pending
      ? action("follow_up","跟进",s.key):"";
    if(s.pending || (g.generation&&!g.revising) || !["running","needs_decision"].includes(g.phase) || !s.task_id)return note+follow;
    const executor=lastState.executors.find(e=>e.id===s.executor_id);
    const steer=s.state==="running" && executor?.steer && s.run_id ? action("steer","追加要求",s.key):"";
    const reroute=["queued","running","failed","ready","syncing"].includes(s.state)?action("reroute","改投 / 返工",s.key):"";
    const exclude=["running","queued","waiting","ready","syncing"].includes(s.state)
      ? action(s.state==="ready"?"exclude":"stop_step",s.state==="ready"?"排除此项":"停止此步",s.key):"";
    return note+steer+follow+reroute+exclude;
  }
`;
