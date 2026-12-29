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
    </details>
    <label>汇总执行器<select name="summary"></select></label>
    <p>每位执行器将收到目标和自己的指令。汇总执行器会收到所有入选结果。请仅选择可信执行器，原生工具沿用其现有权限。</p>
    <p role="alert"></p>
    <button type="button" id="group-close">取消</button>
    <button type="submit">确认并开始</button>
  </form>
</dialog>`;

export const groupScript = `
    const dialog = document.querySelector("#group-dialog");
    const groupForm = document.querySelector("#group-form");
    const workers = document.querySelector("#group-steps");
    const addWorker = document.querySelector("#add-worker");
    const removeWorker = document.querySelector("#remove-worker");
    let groupRequest, groupConversation, groupChoices, editingPlan;
    removeWorker.onclick = () => {
      if (workers.children.length > 2) workers.lastElementChild.remove();
      addWorker.disabled = false;
      removeWorker.disabled = workers.children.length <= 2;
    };
    function workerRow() {
      const row = document.createElement("div");
      row.innerHTML = '<select aria-label="步骤执行器">' + groupChoices + '</select><textarea aria-label="步骤指令" required maxlength="2000" rows="2" placeholder="输入独立的工作步骤"></textarea>';
      row.querySelector("select").selectedIndex = workers.children.length % row.querySelector("select").options.length;
      workers.append(row);
      addWorker.disabled = workers.children.length >= 4;
      removeWorker.disabled = workers.children.length <= 2;
    }
    addWorker.onclick = workerRow;
    document.querySelector("#group-close").onclick = () => dialog.close();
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
      groupForm.elements.sources.value = "";
      groupForm.elements.acceptance.value = "";
      document.querySelector("#shared-requirements").open=false;
      groupForm.elements.summary.innerHTML = groupChoices;
      groupForm.elements.summary.value = executor.value;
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
      const body = {goal,conversation_id:groupConversation,client_request_id:groupRequest,
        executor_id:groupForm.elements.summary.value, steps:Array.from(workers.children,row => ({
          instruction:row.querySelector("textarea").value, executor_id:row.querySelector("select").value
        }))};
      try {
        if (editingPlan) {
          await post("/api/task-groups/"+editingPlan.id+"/actions", JSON.stringify({
            action:"approve", expected_version:editingPlan.version, client_request_id:groupRequest,
            plan:{goal,executor_id:body.executor_id,steps:body.steps}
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
    const foldedGroups = new Set();
    document.addEventListener("click", event => {
      const b = event.target.closest("[data-fold]");
      if(!b)return;
      const key=b.dataset.fold, rows=b.closest(".group-card").querySelector(".group-rows");
      rows.hidden=!rows.hidden;
      if(rows.hidden)foldedGroups.add(key);else foldedGroups.delete(key);
      b.setAttribute("aria-expanded",String(!rows.hidden));
      b.textContent=rows.hidden?"展开步骤":"收起步骤";
    });
    function groupCard(g) {
      const phases = {running:"执行中",needs_decision:"需要处理",synthesizing:"正在汇总",delivered:"已交付",partial:"部分交付",stopped:"已停止",stopping:"停止中"};
      const states = {running:"执行中",checking:"核对启动",queued:"排队中",waiting:"等你回答",ready:"结果可用",syncing:"正在同步",failed:"未完成",stopped:"已停止"};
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
        return '<section class="group-card plan" data-group-id="'+g.id+'"><b>协作计划 · 等你确认</b><p>'+escapeText(g.goal)+'</p>'+
          work.map((s,i)=>'<div><b>'+(i+1)+'. '+label(s.executor_id)+'</b><br>'+escapeText(s.instruction)+'</div>').join("")+
          '<div>汇总交付 · '+label(summary.executor_id)+'</div>'+
          '<p>各执行器接收目标和各自的步骤，汇总执行器接收各步结果。原生工具沿用各自权限。</p>'+
          '<small>预计 '+(work.length+1)+' 次调用，含重试最多 8 次 · '+(available ? (count>1 ? '最多同时执行两步' : '同一执行器将按顺序执行') : '有执行器不可用，请调整分工')+'</small><br>'+
          (available ? action("approve","确认并开始") : "")+action("edit","调整计划")+action("decline","放弃")+'</section>';
      }
      if (g.automatic && g.phase==="stopped" && !work.some(s=>s.task_id)) return '<section class="group-card" data-group-id="'+g.id+'">已放弃协作计划 · 未执行</section>';
      const busy = summary.task_id && ["running","checking","waiting"].includes(summary.state);
      const folded = foldedGroups.has(g.id);
      return '<section class="group-card" data-group-id="'+g.id+'"><b>协作任务 · '+phases[g.phase]+' · '+work.filter(s=>s.state==="ready").length+'/'+work.length+'</b>'+
        '<progress aria-label="可用结果" value="'+work.filter(s=>s.state==="ready").length+'" max="'+work.length+'"></progress>' +
        '<button class="quiet" type="button" data-fold="'+g.id+'" aria-expanded="'+!folded+'">'+(folded?'展开步骤':'收起步骤')+'</button>'+
        '<small>更新于 '+escapeText((g.updated_at||"").split("#")[0].replace("T"," ").slice(0,19))+' UTC</small>'+
        '<div class="group-rows"'+(folded?' hidden':'')+'>'+
        g.steps.map((s,i) => '<div>'+(i<work.length?(i+1)+'. ':'')+escapeText(s.instruction)+'<small> · '+label(s.executor_id)+' · '+(!s.task_id && g.phase==="stopped" ? "已取消" : states[s.state])+'</small>' +
          (s.text && s.key!=="__summary" ? '<details data-progress="group-'+g.id+'-'+s.key+'"><summary>查看结果</summary>'+escapeText(s.text)+'<br><small>运行 '+escapeText(s.run_id || "")+' · 第 '+s.attempt+' 次'+
            (s.evidence || []).filter(e=>e.entry).map(e=>' · '+escapeText(e.entry)+' v'+(e.revision || 0)).join("")+'</small></details>'  : '')+
          (s.history?.length?'<details data-progress="attempts-'+g.id+'-'+s.key+'"><summary>尝试记录 · '+s.history.length+'</summary>'+
            s.history.map(h=>'<small>第 '+h.attempt_no+' 次 · '+label(h.executor_id)+' · '+escapeText(({running:"运行中",done:"完成",failed:"失败",stopped:"已停止",queued:"排队中"})[h.status]||h.status)+' · '+escapeText(h.created_at.split("#")[0])+' · '+escapeText(h.run_id||"未派发")+'</small>').join("<br>")+'</details>':'')+
          stepControls(g,s,action,label)+
          (s.key!=="__summary" && s.state==="failed" && g.phase==="needs_decision" ? action("retry","重试",s.key) : '')+'</div>').join("")+'</div>'+
        (!busy && g.phase==="needs_decision" && work.every(s=>s.state==="ready") ? action("retry_summary","重新汇总"):"")+
        (!busy && g.phase==="needs_decision" && work.some(s=>s.state==="failed") && work.some(s=>s.state==="ready") && work.every(s=>["ready","failed"].includes(s.state)) ? action("partial","用已有结果汇总"):"")+
        (["running","needs_decision","synthesizing"].includes(g.phase) ? action("stop","停止整组"):"")+'</section>';
    }
`;
