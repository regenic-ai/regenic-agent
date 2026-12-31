import { goalImpact, replacementInstruction } from "./impact";
import { planWarnings } from "./planner";
export const groupDialog = `
<dialog id="group-dialog">
  <form id="group-form">
    <h3>协作任务</h3>
    <label>交付目标<textarea required maxlength="2000" rows="2" name="goal"></textarea></label>
    <div id="group-steps"></div>
    <button type="button" id="add-worker">＋ 添加步骤</button>
    <button type="button" id="remove-worker" disabled>移除末步</button>
    <details id="shared-requirements"><summary>共享范围与验收要求</summary>
      <label>允许使用的资料与时间范围<input name="sources" maxlength="360" placeholder="例如 12 月 1–7 日的合成数据，东八区"></label>
      <label>交付格式与验收要求<input name="acceptance" maxlength="360" placeholder="例如 3 条建议，每条附来源"></label>
      <small>这些要求会加入所有步骤和汇总的目标。执行器原生权限不变。</small>
      <label><input type="checkbox" name="evidence"> 无原始证据时，先由我复核</label>
      <label><input type="checkbox" name="strict"> 必须系统级只读（当前执行器未验证，勾选将阻止启动）</label>
    </details>
    <label>汇总执行器<select name="summary"></select></label>
    <label>协调方式<select name="autonomy"><option value="assisted">协助：协调者可回答提问、跟进已完成步骤，并重试一次失败步骤</option><option value="auto">自动：在批准范围内可新增步骤、重试和部分交付</option><option value="manual">手动：提问和失败都交给我</option></select></label>
    <label>最多启动次数<input name="max_starts" type="number" min="8" max="24" value="8"></label>
    <label>最多新增步骤<input name="max_added" type="number" min="0" max="4" value="0"></label>
    <label><input type="checkbox" name="allow_partial"> 允许协调者在授权范围内部分交付</label>
    <label><input type="checkbox" name="serialize"> 步骤会改同一工作区，改为依次执行</label>
    <div id="workspace-setup" hidden>
      <p class="group-warning">当前不能隔离工作区。填写 git 仓库的绝对路径后，步骤可以在独立工作区里执行。</p>
      <label>git 仓库路径<input name="workspace_root" maxlength="1024" placeholder="/Users/you/project" aria-label="git 仓库路径"></label>
      <button type="button" id="save-workspace">保存工作区</button>
    </div>
    <p>每位执行器将收到目标和自己的指令。汇总执行器会收到所有入选结果。请仅选择可信执行器，原生工具沿用其现有权限。</p>
    <p role="alert"></p>
    <button type="button" id="group-close">取消</button>
    <button type="submit">确认并开始</button>
  </form>
</dialog>
<dialog id="goal-dialog"><form id="goal-form">
<h3>调整目标与分工</h3>
<label>新的交付目标<textarea name="goal" rows="3" maxlength="2000" required></textarea></label>
<p>根据目标变化自动勾选，可手动调整。未选步骤继续执行或沿用结果。新目标发给勾选的执行器与汇总方。</p>
<button type="button" id="ask-primary">主助手分析影响</button>
<small id="impact-scope"></small><p id="impact-note" role="status"></p>
<div id="impact"></div><button type="button" id="suggest-again">使用本地推荐</button><p id="cost" aria-live="polite"></p><p role="alert"></p>
<button type="button" id="goal-close">取消</button><button type="submit">确认重做并汇总</button>
</form></dialog>`;

export const groupScript = `
    const dialog = document.querySelector("#group-dialog");
    const groupForm = document.querySelector("#group-form");
    const workers = document.querySelector("#group-steps");
    const addWorker = document.querySelector("#add-worker");
    const removeWorker = document.querySelector("#remove-worker");
    let groupRequest, groupConversation, groupChoices, editingPlan;
    const planHints = ${planWarnings.toString()};
    removeWorker.onclick = () => {
      if (workers.children.length > 2) workers.lastElementChild.remove();
      addWorker.disabled = false;
      removeWorker.disabled = workers.children.length <= 2;
    };
    function workerRow() {
      const row = document.createElement("div");
      row.innerHTML = '<select aria-label="步骤执行器">' + groupChoices + '</select><textarea aria-label="步骤指令" required maxlength="2000" rows="2" placeholder="输入工作步骤"></textarea><input aria-label="依赖步骤" maxlength="20" placeholder="依赖步骤序号，如 1,2；留空表示可并行">';
      row.querySelector("select").selectedIndex = workers.children.length % row.querySelector("select").options.length;
      workers.append(row);
      addWorker.disabled = workers.children.length >= 4;
      removeWorker.disabled = workers.children.length <= 2;
    }
    addWorker.onclick = workerRow;
    document.querySelector("#group-close").onclick = () => dialog.close();
    document.querySelector("#save-workspace").onclick = async () => {
      const root = groupForm.elements.workspace_root.value.trim();
      const alert = groupForm.querySelector("[role=alert]");
      if (!root) {
        alert.textContent = "请填写仓库的绝对路径";
        return;
      }
      try {
        await post("/api/workspace", JSON.stringify({ root }));
        await update();
        document.querySelector("#workspace-setup").hidden = !(lastState.workspace && !lastState.workspace.ready);
        alert.textContent = lastState.workspace?.ready ? "" : "工作区仍不可用";
      } catch (error) {
        alert.textContent = error.message;
      }
    };
    document.querySelector("#group-open").onclick = () => openGroupForm(null);
    function openGroupForm(plan) {
      editingPlan = plan;
      groupForm.querySelector("h3").textContent = plan ? "调整协作计划" : "协作任务";
      if (!lastState || !executor.options.length || !view.id) return report("请先选择可用执行器");
      groupConversation = view.id;
      groupChoices = lastState.executors.filter(e=>e.interactive && (!plan || !lastState.group_policy || lastState.group_policy.allowed.includes(e.id))).map(e=>{
        const same = lastState.executors.filter(item=>item.label===e.label).length>1;
        return '<option value="'+escapeAttr(e.id)+'">'+escapeText(same?e.label+" ("+e.id+")":e.label)+'</option>';
      }).join("");
      groupRequest = crypto.randomUUID();
      groupForm.elements.goal.value = plan ? plan.goal : draft.value;
      groupForm.elements.evidence.checked=!!plan?.require_sources;
      groupForm.elements.strict.checked=false;
      groupForm.elements.sources.value = "";
      groupForm.elements.acceptance.value = "";
      document.querySelector("#shared-requirements").open=false;
      document.querySelector("#workspace-setup").hidden = !(lastState.workspace && !lastState.workspace.ready);
      groupForm.elements.summary.innerHTML = groupChoices;
      groupForm.elements.summary.value = executor.value;
      groupForm.elements.autonomy.value = plan?.autonomy === "manual" || plan?.autonomy === "auto" ? plan.autonomy : "assisted";
      groupForm.elements.max_starts.value = plan?.max_starts || (groupForm.elements.autonomy.value === "auto" ? 16 : 8);
      groupForm.elements.max_added.value = plan?.max_added ?? (groupForm.elements.autonomy.value === "auto" ? 2 : 0);
      groupForm.elements.allow_partial.checked = !!plan?.allow_partial;
      groupForm.elements.serialize.checked = !!plan?.serialize;
      groupForm.elements.autonomy.onchange = () => {
        if (groupForm.elements.autonomy.value !== "auto") return;
        if (Number(groupForm.elements.max_starts.value) <= 8) groupForm.elements.max_starts.value = 16;
        if (Number(groupForm.elements.max_added.value) === 0) groupForm.elements.max_added.value = 2;
      };
      groupForm.querySelector("[role=alert]").textContent = "";
      workers.replaceChildren();
      if (plan) {
        for (const step of plan.steps) {
          if (step.key === "__summary") {
            groupForm.elements.summary.value = step.executor_id;
          } else {
            workerRow();
            workers.lastElementChild.querySelector("textarea").value = step.instruction;
            workers.lastElementChild.querySelector("select").value = step.executor_id;
            workers.lastElementChild.querySelector("input").value = (step.depends_on || []).join(",");
          }
        }
      } else { workerRow(); workerRow(); }
      dialog.showModal();
    };
    groupForm.onsubmit = async event => {
      event.preventDefault();
      const submit = groupForm.querySelector("[type=submit]");
      if (submit.disabled) return;
      submit.disabled = true;
      const original = groupForm.elements.goal.value;
      const sources=groupForm.elements.sources.value.trim(), acceptance=groupForm.elements.acceptance.value.trim();
      const goal=[original.trim(),sources&&"资料与时间范围："+sources,acceptance&&"交付要求："+acceptance].filter(Boolean).join("\\n");
      if(!original.trim()||goal.length>2000){
        groupForm.querySelector("[role=alert]").textContent="请填写目标，目标和共享要求合计不超过 2000 字";
        submit.disabled=false;return;
      }
      const body = {goal,require_sources:groupForm.elements.evidence.checked,strict_readonly:groupForm.elements.strict.checked,autonomy:groupForm.elements.autonomy.value,max_starts:Number(groupForm.elements.max_starts.value),max_added:Number(groupForm.elements.max_added.value),allow_partial:groupForm.elements.allow_partial.checked,serialize:groupForm.elements.serialize.checked,conversation_id:groupConversation,client_request_id:groupRequest,
        executor_id:groupForm.elements.summary.value, steps:Array.from(workers.children,row => {
          const deps = row.querySelector("input").value.split(/[,，\s]+/).filter(Boolean).map(Number);
          return { instruction:row.querySelector("textarea").value, executor_id:row.querySelector("select").value, ...(deps.length?{depends_on:deps}:{}) };
        })};
      try {
        if (editingPlan) {
          await post("/api/task-groups/"+editingPlan.id+"/actions", JSON.stringify({
            action:"approve", expected_version:editingPlan.version, client_request_id:groupRequest,
            plan:{goal,executor_id:body.executor_id,steps:body.steps,require_sources:body.require_sources,strict_readonly:body.strict_readonly,autonomy:body.autonomy,max_starts:body.max_starts,max_added:body.max_added,allow_partial:body.allow_partial,serialize:body.serialize}
          }));
        } else await post("/api/task-groups", JSON.stringify(body));
        dialog.close();
        if (view.id === groupConversation) {
          view.fresh = false;
          if (!editingPlan && draft.value === original) { draft.value = ""; fitDraft(); }
        }
        await update();
      } catch (error) { groupForm.querySelector("[role=alert]").textContent = error.message; }
      finally { submit.disabled = false; }
    };
    const goalDialog=document.querySelector("#goal-dialog"), goalForm=document.querySelector("#goal-form");
    const impact=document.querySelector("#impact");
    document.querySelector("#goal-close").onclick=()=>goalDialog.close();
    function openGoal(g) {
      const suggestImpact = ${goalImpact.toString()};
      const replacement = ${replacementInstruction.toString()};
      const steps=g.steps.filter(s=>s.key!=="__summary").map(s=>({...s,label:lastState.executors.find(e=>e.id===s.executor_id)?.label||s.executor_id}));
      const target=goalForm.elements.goal;
      target.value=g.goal;
      const alert=goalForm.querySelector("[role=alert]");
      alert.textContent="";
      impact.innerHTML=steps.map((s,i)=>'<div><label><input type="checkbox" value="'+escapeAttr(s.key)+'"> '+(i+1)+'. '+escapeText(s.label)+'</label> <small></small><textarea rows="2" maxlength="2000" aria-label="步骤 '+(i+1)+'">'+escapeText(s.instruction)+'</textarea></div>').join("");
      const boxes=Array.from(impact.querySelectorAll("input"));
      const submit=goalForm.querySelector("[type=submit]");
      const manual=new Set(), edited=new Set();
      const ask=goalForm.querySelector("#ask-primary"), note=goalForm.querySelector("#impact-note");
      const name=lastState.executors.find(e=>e.id===g.primary)?.label||"主助手";
      goalForm.querySelector("#impact-scope").textContent=" 将原请求、目标变化、分工和状态发给 "+name+"，计 1 次调用。";
      let submittingGoal=false, analyzing=false, serial=0, advice=null;
      note.textContent="本地规则预览。分析只给建议，确认后才会重做。";
      const manualReset=()=>{serial++;analyzing=false;advice=null;note.textContent="本地规则预览";};
      goalDialog.onclose=()=>{serial++;};
      async function consult(){
        const original=target.value.trim(), ticket=++serial;
        const path="/api/task-groups/"+g.id+"/impact";
        analyzing=true;advice=null;
        note.textContent=name+" 正在结合上下文分析，可切回本地推荐。";
        preview();
        try{
          const current=lastState.task_groups.find(v=>v.id===g.id);
          if(!current || current.goal!==g.goal || steps.some((s,i)=>s.task_id!==current.steps[i]?.task_id))
            throw new Error("分工已变化，请重新打开核对");
          const started=Date.now();
          let item;
          while(ticket===serial && goalDialog.open){
            const response=await fetch(item?path+"/"+item.id:path,item?{cache:"no-store",signal:AbortSignal.timeout(8000)}:{
              method:"POST",headers:{"content-type":"application/json"},signal:AbortSignal.timeout(10000),
              body:JSON.stringify({goal:original,expected_version:current.version})
            });
            const result=await response.json();
            if(ticket!==serial||!goalDialog.open)return;
            if(!response.ok)throw new Error(result.error?.message||"分析服务不可用");
            item=result;
            g={...g,impact_calls:item.calls};
            if(item.state==="ready"){
              const latest=lastState.task_groups.find(v=>v.id===g.id);
              if(!latest||latest.goal!==g.goal||steps.some((s,i)=>s.task_id!==latest.steps[i]?.task_id))
                throw new Error("计划已变化");
              advice=item;
              note.textContent="主助手建议 · "+name+"："+item.reason+"。已保留手动选择和必选项。";
              break;
            }
            if(item.state!=="active"||Date.now()-started>46000)throw new Error("未获得有效建议");
            await new Promise(resolve=>setTimeout(resolve,900));
          }
        }catch(e){
          if(ticket===serial)note.textContent="使用本地规则 · "+e.message;
        }finally{
          if(ticket===serial){analyzing=false;preview(true);}
        }
      }
      ask.onclick=consult;
      function preview(auto=false){
        const free=8-(g.impact_calls||0)-g.steps.reduce((n,s)=>n+s.attempt,0);
        const suggestions=suggestImpact(g.goal,target.value,steps);
        ask.disabled=analyzing||submittingGoal||free<3||!target.value.trim()||target.value.trim()===g.goal;
        if(advice)suggestions.forEach((pick,i)=>{
          if(pick.required||pick.reason==="明确保留"||pick.reason==="共享范围变化")return;
          pick.redo=advice.affected.includes(steps[i].key);
          pick.reason=pick.redo?"主助手建议重做":"主助手建议保留";
        });
        const states={running:"执行中",waiting:"等待回答",queued:"排队中",ready:"已有结果",checking:"核对启动",syncing:"同步中",failed:"失败",stopped:"已停止"};
        boxes.forEach((box,i)=>{
          const row=box.closest("div"), pick=suggestions[i], step=steps[i];
          if((auto&&!manual.has(box))||pick.required)box.checked=pick.redo;
          box.disabled=pick.required;
          const field=row.querySelector("textarea");
          if(auto && !edited.has(box)){
            const proposal=pick.redo && suggestions.filter(item=>item.redo).length===1 &&
              replacement(g.goal,target.value,step.instruction,pick.anchor);
            field.value=proposal||step.instruction;
          }
          field.disabled=!box.checked;
          row.querySelector("small").textContent=(states[step.state]||"")+" · "+(manual.has(box)?"手动选择":pick.reason)+(box.checked&&!edited.has(box)&&field.value!==step.instruction?" · 已更新指令，请核对":"");
        });
        const count=boxes.filter(b=>b.checked).length;
        const retiring=steps.filter((s,i)=>boxes[i].checked && ["running","waiting"].includes(s.state)).map(s=>s.label);
        if(g.phase==="synthesizing")retiring.push("旧汇总");
        const warning=retiring.length?" 将请求停止 "+retiring.join("、")+"，等待结束后替换，旧结果不进入新汇总。":"";
        document.querySelector("#cost").textContent="重做 "+count+" 步，保留 "+(steps.length-count)+" 步。另需 1 次汇总，剩余 "+free+" 次调用。"+warning+(count+1>free?" 超出预算。":"");
        submit.textContent=count?"确认重做并汇总":"仅更新汇总目标";
        submit.disabled=analyzing||submittingGoal||!target.value.trim()||(!count&&target.value.trim()===g.goal)||count+1>free;
      }
      impact.onchange=e=>{if(e.target.type==="checkbox")manual.add(e.target);preview();};
      impact.oninput=e=>{if(e.target.tagName==="TEXTAREA"){const box=e.target.closest("div").querySelector("input");manual.add(box);edited.add(box);}};
      document.querySelector("#suggest-again").onclick=()=>{manualReset();manual.clear();preview(true);};
      target.oninput=()=>{manualReset();preview(true);};
      preview();
      const request=crypto.randomUUID();
      goalForm.onsubmit=async event=>{
        event.preventDefault();if(submit.disabled)return;
        const latest=lastState.task_groups.find(v=>v.id===g.id);
        if(!latest || latest.version!==g.version){
          if(latest && latest.goal===g.goal && steps.every((s,i)=>latest.steps[i]?.task_id===s.task_id) &&
            !latest.steps.some(s=>s.pending) && !["stopped","stopping"].includes(latest.phase)){
            g={...latest,impact_calls:Math.max(g.impact_calls||0,latest.impact_calls||0)};
            steps.forEach((s,i)=>Object.assign(s,g.steps[i]));
            preview(true);
            alert.textContent="进度已更新，请核对步骤状态和预算后再次确认。";
          }else alert.textContent="计划已变化，请关闭后重新打开核对。";
          return;
        }
        const selected=boxes.filter(b=>b.checked);
        submittingGoal=true;ask.disabled=true;
        submit.disabled=true;
        try{
          await post("/api/task-groups/"+g.id+"/actions",JSON.stringify({
            action:"revise_goal",expected_version:g.version,client_request_id:request,goal:goalForm.elements.goal.value,
            affected:selected.map(b=>b.value),instructions:Object.fromEntries(selected.map(b=>[b.value,b.closest("div").querySelector("textarea").value]))
          }));
          goalDialog.close();await update();
        }catch(e){submittingGoal=false;alert.textContent=e.message;await update();preview();}
      };
      goalDialog.showModal();
    }
    const foldedGroups = new Set(), expandedGroups=new Set();
    document.addEventListener("click", event => {
      const b = event.target.closest("[data-fold]");
      if(!b)return;
      const key=b.dataset.fold, rows=b.closest(".group-card").querySelector(".group-rows");
      rows.hidden=!rows.hidden;
      if(rows.hidden){foldedGroups.add(key);expandedGroups.delete(key);}
      else {foldedGroups.delete(key);expandedGroups.add(key);}
      b.setAttribute("aria-expanded",String(!rows.hidden));
      b.textContent=rows.hidden?"展开步骤":"收起步骤";
    });
    function payloadPreview(payload) {
      const rows = payload && typeof payload === "object" && Array.isArray(payload.rows) ? payload.rows : null;
      if (!rows || !rows.length) return "";
      const columns = [...new Set(rows.flatMap(row => row && typeof row === "object" ? Object.keys(row) : []))];
      if (!columns.length) return "";
      return '<table data-payload-preview><thead><tr>'+columns.map(name=>'<th>'+escapeText(name)+'</th>').join("")+'</tr></thead><tbody>'+
        rows.map(row=>'<tr>'+columns.map(name=>'<td>'+escapeText(row && typeof row === "object" && row[name] != null ? String(row[name]) : "")+'</td>').join("")+'</tr>').join("")+
        '</tbody></table>';
    }
    function outboundBlock(g) {
      const items = g.outbound || [];
      if (!items.length) return "";
      const waiting = items.filter(item => item.state === "awaiting");
      return '<div data-outbound="'+g.id+'"><b>待发送</b>'+
        (waiting.length > 1 ? '<button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="approve_outbound" data-key="all">全部批准</button>' : "")+
        items.map(item => '<div data-outbound-id="'+escapeAttr(item.id)+'"><small>'+escapeText(item.label)+' · '+(item.state==="awaiting"?"等你确认":item.state==="checking"?"正在核对":"发送失败")+'</small><p>'+escapeText(item.body)+'</p>'+
          payloadPreview(item.payload)+
          (item.payload_error?'<small class="group-warning">'+escapeText(item.payload_error)+'</small>':'')+
          (item.reason?'<small class="group-warning">'+escapeText(item.reason)+'</small>':'')+
          (item.state==="awaiting"?'<textarea maxlength="20000" aria-label="修改待发内容">'+escapeText(item.body)+'</textarea><button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="approve_outbound" data-key="'+escapeAttr(item.id)+'">批准</button><button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="edit_outbound" data-key="'+escapeAttr(item.id)+'">修改后批准</button><button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="reject_outbound" data-key="'+escapeAttr(item.id)+'">拒绝</button>':'')+
          (item.state==="failed"?'<button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="retry_outbound" data-key="'+escapeAttr(item.id)+'">重试</button><button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="abandon_outbound" data-key="'+escapeAttr(item.id)+'">放弃</button>':'')+
        '</div>').join("")+'</div>';
    }
    function groupCard(g) {
      const phases = {running:"执行中",needs_decision:"需要处理",synthesizing:"正在汇总",delivered:"已交付",partial:"部分交付",stopped:"已停止",stopping:"停止中"};
      const states = {running:"执行中",checking:"核对启动",queued:"排队中",blocked:"前置步骤未完成",waiting:g.holds_user?"协调者处理中":"等你回答",ready:"结果可用",syncing:"正在同步",failed:"未完成",stopped:"已停止"};
      const label = id => {
        const name = lastState.executors.find(e => e.id === id)?.label || id;
        return escapeText(lastState.executors.filter(e=>e.label===name).length>1 ? name+" ("+id+")" : name);
      };
      const work = g.steps.filter(s => s.key !== "__summary");
      const action = (name,text,key) => '<button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="'+name+'" data-key="'+(key||"")+'">'+text+'</button>';
      const summary = g.steps.find(s=>s.key==="__summary");
      if (g.phase === "awaiting_approval") {
        const available = g.steps.every(s=>lastState.executors.some(e=>e.id===s.executor_id && e.interactive && (!lastState.group_policy || lastState.group_policy.allowed.includes(e.id))));
        const count = new Set(work.map(s=>s.executor_id)).size;
        const hints = planHints(work.map(s=>({instruction:s.instruction,depends_on:s.depends_on})));
        return '<section class="group-card plan" data-group-id="'+g.id+'"><b>协作计划 · 等你确认</b><p>'+escapeText(g.goal)+'</p>'+
          '<label>交付到哪里 <select name="deliver_to" aria-label="交付到哪里"><option value="">发起对话</option>'+(g.delivery_addresses||[]).map(item=>'<option value="thread:'+escapeAttr(item.id)+'"'+(g.deliver_to==="thread:"+item.id?" selected":"")+'>'+escapeText(item.label)+'</option>').join("")+'</select></label>'+
          '<label><input name="open_delivery" type="checkbox"> 发到这个地址时不再确认</label>'+
          work.map((s,i)=>'<div><b>'+(i+1)+'. '+label(s.executor_id)+'</b>'+(s.depends_on?.length?'<small> · 等待步骤 '+s.depends_on.join('、')+'</small>':'')+'<br>'+escapeText(s.instruction)+(hints[i]?'<br><small class="group-warning" data-plan-hint>'+escapeText(hints[i])+'</small>':'')+'</div>').join("")+
          '<div>汇总交付 · '+label(summary.executor_id)+(g.require_sources?' · 缺少原始证据时需复核':'')+'</div>'+
          '<p>各执行器接收目标和各自的步骤，汇总执行器接收各步结果。原生工具沿用各自权限。</p>'+
          '<label>协调方式 <select name="autonomy" aria-label="协调方式"><option value="assisted"'+(g.autonomy==="assisted"||!g.autonomy?" selected":"")+'>协助：可回答提问、跟进已完成步骤，并重试一次失败步骤</option><option value="auto"'+(g.autonomy==="auto"?" selected":"")+'>自动：在批准范围内可新增步骤、重试和部分交付</option><option value="manual"'+(g.autonomy==="manual"?" selected":"")+'>手动：提问和失败都交给我</option></select></label>'+
          '<label>最多启动 <input name="max_starts" type="number" min="8" max="24" value="'+(g.max_starts||8)+'" aria-label="最多启动次数"></label>'+
          '<label>最多新增 <input name="max_added" type="number" min="0" max="4" value="'+(g.max_added||0)+'" aria-label="最多新增步骤"></label>'+
          '<label><input name="allow_partial" type="checkbox"'+(g.allow_partial?" checked":"")+'> 允许部分交付</label>'+
          (g.workspace_warning?'<p class="group-warning" data-workspace-warning>当前不能隔离工作区。若这些步骤会改同一仓库，可能互相覆盖。</p>'+(lastState.workspace&&!lastState.workspace.ready?'<label>git 仓库路径<input name="workspace_root" maxlength="1024" placeholder="/Users/you/project" aria-label="git 仓库路径"></label><button type="button" class="quiet" data-act="workspace">保存工作区</button>':'')+'<label><input name="serialize" type="checkbox"'+(g.serialize?" checked":"")+'> 改为依次执行</label>':'')+
          '<small data-plan-pace>预计 '+(work.length+1)+' 次调用，含重试和协调最多 '+(g.max_starts||8)+' 次 · '+(available ? (g.serialize || count<=1 ? '步骤将按顺序执行' : '最多同时执行两步') : '有执行器不可用，请调整分工')+(g.autonomy!=="manual"?' · 确认后协调者可在此范围内自行安排':'')+'</small><br>'+
          (available ? action("approve","确认并开始") : "")+action("edit","调整计划")+action("decline","放弃")+'</section>';
      }
      if (g.automatic && g.phase==="stopped" && !work.some(s=>s.task_id)) return '<section class="group-card" data-group-id="'+g.id+'">已放弃协作计划 · 未执行</section>';
      const busy = summary.task_id && ["running","checking","waiting"].includes(summary.state);
      const done=["delivered","partial"].includes(g.phase);
      const folded = foldedGroups.has(g.id) || (done && !expandedGroups.has(g.id));
      const trees = g.worktree_open === false ? [] : work.filter(s => s.workspace);
      const diffControls = (s) => '<button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="diff" data-key="'+s.key+'">查看改动</button><pre data-diff="'+g.id+'-'+s.key+'" hidden></pre><button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="diff_more" data-key="'+s.key+'" hidden>继续查看改动</button>';
      const budget=(g.max_starts||8)-(g.impact_calls||0)-(g.coordinator_calls||0)-g.steps.reduce((n,s)=>n+s.attempt,0);
      const issues=g.steps.filter(s=>s.offline||(!g.holds_user&&(s.state==="failed"||s.state==="waiting")));
      const hint=g.steps.some(s=>s.pending&&s.control?.kind==="replan")?"目标已调整，等待旧执行结束。旧结果不会纳入汇总。":g.stale?"来源有更新，请重新核对":g.review?"缺少原始证据，请复核后决定是否汇总":
        issues.map(s=>label(s.executor_id)+(s.offline?" 离线":s.state==="waiting"?" 等你回答":s.excluded?" 已排除":" 未完成")).join(" · ");
      const sources=work.map((s,i)=>s.state==="ready"?action("source","[S"+(i+1)+"] "+label(s.executor_id),s.key):"").join("");
      const history=(g.editions||[]).filter(v=>g.revising||v.generation!==g.generation).map(v=>'<details data-progress="version-'+g.id+'-'+v.generation+'"><summary>历史交付 · 第 '+v.generation+' 版</summary>'+escapeText(v.text||"来源已变化，旧内容不可用")+'</details>').join("");
      return '<section class="group-card" data-group-id="'+g.id+'"><b>协作任务 · '+phases[g.phase]+' · '+work.filter(s=>s.state==="ready").length+'/'+work.length+'</b>'+
        '<progress aria-label="可用结果" value="'+work.filter(s=>s.state==="ready").length+'" max="'+work.length+'"></progress>' +
        '<button class="quiet" type="button" data-fold="'+g.id+'" aria-expanded="'+!folded+'">'+(folded?'展开步骤':'收起步骤')+'</button>'+
        '<small>更新于 '+escapeText((g.updated_at||"").split("#")[0].replace("T"," ").slice(0,19))+' UTC</small>'+
        (budget===0&&g.phase==="needs_decision"?'<p class="group-warning">调用预算已用完，请保留已有结果并停止本组。</p>':'')+
        (hint?'<p class="group-warning">'+escapeText(hint)+'</p>':'')+
        (g.holds_user||g.coordinating?'<p>协调者正在处理新的事件。</p>':'')+
        (g.delivery_blocked?'<div data-redeliver="'+g.id+'"><p class="group-warning">最终交付没有发出。可以改投发起对话，或另选一个地址。</p><label>交付到哪里 <select name="redeliver_to" aria-label="重新交付到哪里"><option value="">发起对话</option>'+(g.delivery_addresses||[]).map(item=>'<option value="thread:'+escapeAttr(item.id)+'">'+escapeText(item.label)+'</option>').join("")+'</select></label><button type="button" class="quiet" data-act="group" data-id="'+g.id+'" data-version="'+g.version+'" data-op="redeliver">重新交付</button></div>':'')+
        (g.gate?'<div class="card group-gate" data-card="'+escapeAttr("gate-"+g.gate.id)+'" data-gate="'+escapeAttr(g.gate.id)+'" data-group="'+g.id+'" data-version="'+g.version+'">'+renderQuestion({id:"gate-"+g.gate.id,payload:g.gate.payload},"")+'</div>':'')+
        outboundBlock(g)+
        (trees.length?'<div data-worktree-review>'+trees.map((s)=>'<div><small data-workspace>步骤 '+(work.indexOf(s)+1)+' · 工作区 · '+escapeText(s.workspace.branch)+(s.workspace.target?' · 合并到 '+escapeText(s.workspace.target):'')+'</small> '+diffControls(s)+'</div>').join("")+'</div>':'')+
        (g.activity?.length?'<details data-progress="activity-'+g.id+'"><summary>活动 · '+escapeText(g.activity.at(-1).body)+'</summary>'+(g.activity_omitted?'<small>更早的 '+g.activity_omitted+' 条已省略</small><br>':'')+g.activity.map(item=>'<small>'+escapeText((item.at||"").split("#")[0].replace("T"," ").slice(11,19))+' UTC · '+escapeText(item.body)+'</small>').join("<br>")+'</details>':'')+
        (done?'<div>第 '+g.generation+' 版 · 查看依据 '+sources+'</div>':'')+history+
        ((done||["running","needs_decision","synthesizing"].includes(g.phase))&&budget>=1&&!g.steps.some(s=>s.pending)?action("revise_goal",done?"调整目标并重做":"调整目标"):"")+
        ((done||g.phase==="stopped")&&g.worktree_kept&&!g.gate?('<p>工作区改动仍保留。</p>'+action("review_worktree","合并或放弃改动")):"")+
        '<div class="group-rows" '+(folded?' hidden':'')+'>'+
        g.steps.filter(s=>s.key!=="__summary"||!g.revising||s.pending).map((s,i) => '<div>'+(i<work.length?(i+1)+'. ':'')+escapeText(s.instruction)+'<small> · '+label(s.executor_id)+' · '+(!s.task_id && g.phase==="stopped" ? "已取消" : (s.excluded||states[s.state]))+'</small>' +
          (!s.task_id&&s.depends_on?.length?'<small> · 依赖步骤 '+s.depends_on.join('、')+'</small>':'')+
          (s.question?'<div class="card group-question" data-card="'+escapeAttr("question-"+s.question.id)+'" data-worker-question="'+escapeAttr(s.question.id)+'" data-group="'+g.id+'" data-version="'+g.version+'">'+renderQuestion({id:"question-"+s.question.id,payload:s.question.payload},"").replace("提交回答",g.holds_user?"由我回答":"提交回答")+'</div>':'')+
          (s.offline?'<small> · 等待重新连接，尚未派发</small>':'')+
          ((s.state==="stopped"||s.state==="failed")&&s.status_line?'<small> · '+escapeText(s.status_line)+'</small>':'')+
          (s.last_activity&&s.state==="running"&&Date.now()-Date.parse(s.last_activity.split("#")[0])>900000?'<small> · 已超过 15 分钟无进展，请核对执行器</small>':'')+
          (s.workspace&&g.worktree_open!==false?'<br><small data-workspace>工作区 · '+escapeText(s.workspace.branch)+(s.workspace.target?' · 合并到 '+escapeText(s.workspace.target):'')+'</small>':'')+
          (s.text && s.key!=="__summary" ? '<details data-progress="group-'+g.id+'-'+s.key+'"><summary>查看结果 · '+((s.evidence||[]).some(e=>e.entry)?"有来源记录":"执行器陈述")+'</summary>'+escapeText(s.text)+'<br><small>运行 '+escapeText(s.run_id || "")+' · 第 '+s.attempt+' 次'+
            (s.evidence || []).filter(e=>e.entry).map(e=>' · '+escapeText(e.entry)+' v'+(e.revision || 0)).join("")+'</small>'+(s.artifacts?'<br><small>产物'+(s.artifacts.branch?' · '+escapeText(s.artifacts.branch):'')+(s.artifacts.files?.length?' · '+s.artifacts.files.map(escapeText).join('、'):'')+'</small>':'')+(s.source_thread_id?'<br><button type="button" class="quiet" data-act="thread" data-thread="'+escapeAttr(s.source_thread_id)+'">查看执行会话</button>':'')+'</details>'  : '')+
          (s.history?.length?'<details data-progress="attempts-'+g.id+'-'+s.key+'"><summary>尝试记录 · '+s.history.length+'</summary>'+
            s.history.map(h=>'<small>第 '+h.attempt_no+' 次 · '+label(h.executor_id)+' · '+escapeText(({running:"运行中",done:"完成",cancelled:"已取消",failed:"失败",stopped:"已停止",queued:"排队中"})[h.status]||h.status)+' · '+escapeText(h.created_at.split("#")[0])+' · '+escapeText(h.run_id||"未派发")+(h.unsupported&&h.status==="running"?" · 远端不支持取消，仍在等待执行结束":"")+'</small>').join("<br>")+'</details>':'')+
          stepControls(g,s,action,label)+
          (budget>1 && s.key!=="__summary" && s.state==="failed" && g.phase==="needs_decision" ? action("retry","重试",s.key) : '')+'</div>').join("")+'</div>'+
        (budget>0 && !busy && g.phase==="needs_decision" && work.every(s=>s.state==="ready") ? action("retry_summary",g.review?"已复核，继续汇总":"重新汇总"):"")+
        (budget>0 && !busy && g.phase==="needs_decision" && work.some(s=>s.state==="failed") && work.some(s=>s.state==="ready") && work.every(s=>["ready","failed"].includes(s.state)) ? action("partial","用已有结果汇总"):"")+
        (["running","needs_decision","synthesizing"].includes(g.phase) ? action("stop","停止整组"):"")+'</section>';
    }
    document.addEventListener("change", event => {
      const field = event.target;
      if (field?.name === "serialize") {
        const pace = field.closest(".group-card")?.querySelector("[data-plan-pace]");
        if (pace) pace.textContent = pace.textContent.replace(field.checked ? "最多同时执行两步" : "步骤将按顺序执行", field.checked ? "步骤将按顺序执行" : "最多同时执行两步");
        return;
      }
      if (!field || field.name !== "autonomy" || field.value !== "auto") return;
      const root = field.form || field.closest(".group-card");
      const starts = root?.querySelector("[name=max_starts]");
      const added = root?.querySelector("[name=max_added]");
      if (starts && Number(starts.value) <= 8) starts.value = 16;
      if (added && Number(added.value) === 0) added.value = 2;
    });
`;
