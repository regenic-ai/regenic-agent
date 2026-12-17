import { validateAnswers } from "./questions";

/** Keep checked and typed answers when a poll redraws the chat. Identical markup is left alone. */
export function retainCardChoices(
  chat: {
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    innerHTML: string;
    querySelectorAll(selector: string): Iterable<{
      value: string;
      checked?: boolean;
      getAttribute(name: string): string | null;
      closest(selector: string): { getAttribute(name: string): string | null } | null;
    }>;
    querySelector(selector: string): null | {
      querySelector(selector: string): null | {
        querySelector(selector: string): null | { value: string };
        querySelectorAll(selector: string): Iterable<{
          value: string;
          checked: boolean;
          getAttribute(name: string): string | null;
        }>;
      };
    };
  },
  html: string,
): void {
  const checks = [];
  const texts = [];
  for (const input of chat.querySelectorAll("input")) {
    const card = input.closest("[data-card]");
    const question = input.closest("[data-question]");
    const cardId = card ? card.getAttribute("data-card") : "";
    const questionId = question ? question.getAttribute("data-question") : "";
    if (!cardId || !questionId) continue;
    if (input.checked) checks.push({ card: cardId, question: questionId, value: input.value });
    if (input.getAttribute("data-custom") != null) {
      texts.push({ card: cardId, question: questionId, value: input.value });
    }
  }
  if (chat.getAttribute("data-markup") === html) return;
  chat.setAttribute("data-markup", html);
  chat.innerHTML = html;
  const quoted = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const locate = (item: { card: string; question: string }) => {
    const card = chat.querySelector('[data-card="' + quoted(item.card) + '"]');
    return card ? card.querySelector('[data-question="' + quoted(item.question) + '"]') : null;
  };
  for (const item of checks) {
    const question = locate(item);
    if (!question) continue;
    for (const option of question.querySelectorAll("input")) {
      if (option.getAttribute("data-custom") != null) continue;
      if (option.value === item.value) option.checked = true;
    }
  }
  for (const item of texts) {
    const question = locate(item);
    const field = question ? question.querySelector("input[data-custom]") : null;
    if (field) field.value = item.value;
  }
}

export function agentPageHtml(): string {
  return `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>个人代理</title>
  <style>
    :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; --bg:#f8f9fb; --surface:#fff; --text:#20242c; --muted:#737b89; --line:#e5e9ef; --accent:#286ce8; --soft:#f1f4f8; }
    * { box-sizing:border-box; }
    [hidden] { display:none !important; }
    html, body { height:100%; }
    body { margin:0; color:var(--text); background:var(--bg); display:flex; flex-direction:column; }
    button, select, textarea, input { font:inherit; }
    button { cursor:pointer; }
    button:focus-visible, select:focus-visible, textarea:focus-visible, input:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
    button:disabled { cursor:not-allowed; opacity:.5; }
    header { flex:none; display:flex; align-items:center; justify-content:space-between; gap:16px; padding:22px 32px; border-bottom:1px solid var(--line); background:var(--bg); }
    .heading { display:flex; align-items:center; gap:11px; min-width:0; }
    .mark { display:grid; place-items:center; width:34px; height:34px; border-radius:11px; background:#e9f0ff; color:var(--accent); font-size:19px; }
    .heading strong { display:block; font-size:16px; letter-spacing:.02em; }
    .heading small { display:block; margin-top:3px; color:var(--muted); font-size:12px; }
    .header-actions { display:flex; align-items:center; gap:8px; }
    select, button.quiet { border:1px solid var(--line); border-radius:9px; color:var(--text); background:var(--surface); padding:8px 11px; }
    select { max-width:180px; }
    button.quiet:hover, .card button[data-act="suggest"]:hover { background:var(--soft); }
    .conversation { flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain; }
    .content { max-width:800px; margin:0 auto; padding:28px 28px 18px; }
    .notice { display:flex; gap:12px; align-items:flex-start; margin-bottom:24px; padding:14px 16px; border:1px solid #f0dfb4; border-radius:12px; background:#fffbf1; color:#6d5420; font-size:13px; line-height:1.6; }
    .notice-icon { flex:none; display:grid; place-items:center; width:22px; height:22px; border-radius:50%; background:#f8e8be; font-weight:700; }
    .notice strong { display:block; color:#533e15; font-size:14px; }
    #chat { display:flex; flex-direction:column; gap:14px; }
    .bubble { max-width:88%; padding:14px 17px; border-radius:15px; white-space:pre-wrap; line-height:1.7; font-size:14px; overflow-wrap:anywhere; }
    .user { align-self:flex-end; background:var(--accent); color:white; border-bottom-right-radius:5px; }
    .agent, .system, .card { align-self:flex-start; background:var(--surface); border:1px solid var(--line); border-bottom-left-radius:5px; }
    .card { width:min(100%, 620px); }
    .card button { margin:10px 6px 0 0; }
    button:not(.quiet) { border:0; border-radius:9px; padding:9px 14px; background:var(--accent); color:white; }
    .card button[data-act="suggest"] { color:var(--text); background:var(--soft); border:1px solid var(--line); text-align:left; line-height:1.45; }
    .card input[data-custom] { display:block; width:100%; margin-top:8px; border:1px solid var(--line); border-radius:8px; padding:9px; background:var(--surface); color:var(--text); }
    .card label { display:inline-flex; align-items:center; gap:4px; margin:8px 12px 0 0; }
    .card .note { color:#a15c1e; opacity:1; }
    .note { display:block; margin-top:5px; font-size:12px; opacity:.75; }
    .task { color:var(--muted); font-size:12px; padding:0 4px; }
    .task button { font-size:12px; }
    .bubble.user button { display:block; margin-top:8px; }
    #memory { margin-bottom:18px; padding:18px; border:1px solid var(--line); border-radius:14px; background:var(--surface); }
    #memory h2 { margin:0 0 8px; font-size:13px; color:var(--muted); }
    #memory pre { margin:0 0 18px; white-space:pre-wrap; overflow-wrap:anywhere; font:13px/1.6 inherit; }
    #memory pre:last-child { margin-bottom:0; }
    .composer-wrap { flex:none; padding:12px 28px 22px; background:var(--bg); }
    form { max-width:744px; margin:0 auto; padding:12px; border:1px solid #dce2eb; border-radius:16px; background:var(--surface); box-shadow:0 3px 16px #27364b0a; }
    textarea { display:block; width:100%; min-height:48px; max-height:160px; resize:vertical; padding:4px; border:0; outline:none; color:var(--text); background:transparent; line-height:1.6; }
    textarea::placeholder { color:#9aa1ad; }
    .composer-bottom { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-top:8px; }
    .composer-hint { font-size:12px; color:var(--muted); }
    .composer-actions { display:flex; align-items:center; gap:10px; }
    #send-wait { margin:0; color:var(--muted); }
    #send { min-width:64px; }
    @media (max-width:560px) { header { padding:16px; } .content { padding:20px 16px; } .composer-wrap { padding:8px 16px 16px; } .heading small, .composer-hint { display:none; } .bubble { max-width:94%; } select { max-width:115px; } }
    :root[data-theme="dark"] { color-scheme:dark; --bg:#17191d; --surface:#22252b; --text:#e8eaf0; --muted:#a1a9b7; --line:#383d47; --soft:#2e333c; --accent:#548bfa; }
    :root[data-theme="dark"] .mark { background:#263a60; color:#a5c3ff; }
    :root[data-theme="dark"] .notice { background:#302a1d; border-color:#5c4c29; color:#e6d2a0; }
    :root[data-theme="dark"] .notice strong { color:#f4e4b9; }
    :root[data-theme="dark"] .notice-icon { background:#5c4c29; }
  </style>
</head>
<body>
  <header>
    <div class="heading"><span class="mark" aria-hidden="true">✳</span><div><strong>个人代理</strong><small>你的任务与对话</small></div></div>
    <div class="header-actions">
      <select id="executor" aria-label="选择执行器" hidden></select>
      <button class="quiet" id="memory-toggle" type="button" aria-expanded="false" aria-controls="memory">记忆</button>
    </div>
  </header>
  <div class="conversation" id="conversation">
    <div class="content">
      <section id="memory" hidden></section>
      <div class="notice" id="missing-executor" hidden role="status"><span class="notice-icon" aria-hidden="true">!</span><div><strong>还没有可用的 Agent</strong>前往左侧「应用」安装支持对话的 Agent。你可以先留下消息，Agent 就绪后会继续处理。</div></div>
      <main id="chat" aria-label="对话"></main>
    </div>
  </div>
  <div class="composer-wrap"><form id="composer">
    <textarea id="draft" aria-label="输入消息" placeholder="交代一件事…" rows="2"></textarea>
    <div class="composer-bottom"><span class="composer-hint">Enter 发送 · Shift + Enter 换行</span><div class="composer-actions"><span id="send-wait" class="note" role="status">正在连接…</span><button id="send" type="submit" disabled>发送 ↑</button></div></div>
  </form></div>
  <script>
    const retainCardChoices = ${retainCardChoices.toString()};
    const validateAnswers = ${validateAnswers.toString()};
    const chat = document.querySelector("#chat");
    const memory = document.querySelector("#memory");
    const executor = document.querySelector("#executor");
    const draft = document.querySelector("#draft");
    const conversation = document.querySelector("#conversation");
    const missingExecutor = document.querySelector("#missing-executor");
    const memoryToggle = document.querySelector("#memory-toggle");
    const bridge = window.regenic;
    function applyTheme(theme) { document.documentElement.dataset.theme = theme && theme.mode === "dark" ? "dark" : "light"; }
    if (bridge && typeof bridge.theme === "function") applyTheme(bridge.theme());
    if (bridge && typeof bridge.onThemeChange === "function") bridge.onThemeChange(applyTheme);
    draft.focus();
    draft.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        document.querySelector("#composer").requestSubmit();
      }
    });
    memoryToggle.onclick = () => {
      memory.hidden = !memory.hidden;
      memoryToggle.setAttribute("aria-expanded", String(!memory.hidden));
    };
    executor.onchange = async () => {
      await fetch("/api/executor", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ executor_id: executor.value }),
      });
      await refresh();
    };
    const sendButton = document.querySelector("#send");
    const sendWait = document.querySelector("#send-wait");
    let known = [];
    let outgoing = [];
    let ready = false;
    document.querySelector("#composer").onsubmit = (event) => {
      event.preventDefault();
      const text = draft.value.trim();
      if (!text || !ready) return;
      outgoing.push({
        clientId: crypto.randomUUID(),
        text,
        failed: false,
        inflight: false,
        acked: false,
        saved: false,
      });
      draft.value = "";
      renderOutgoing();
      conversation.scrollTop = conversation.scrollHeight;
      void deliverQueue();
    };
    function pendingMessages() {
      return outgoing.filter((item) => !item.acked);
    }
    function queueBody() {
      return JSON.stringify({
        messages: pendingMessages().map((item) => ({ text: item.text, client_id: item.clientId })),
      });
    }
    function deliverableMessages() {
      const batch = [];
      for (const item of outgoing) {
        if (item.acked) continue;
        if (item.failed) break;
        batch.push(item);
      }
      return batch;
    }
    async function deliverQueue() {
      const batch = deliverableMessages();
      if (!batch.length) return;
      for (const item of batch) item.inflight = true;
      renderOutgoing();
      const bridge = window.regenic;
      const unsaved = batch.filter((item) => !item.saved);
      if (unsaved.length && bridge && typeof bridge.rememberOutgoing === "function") {
        try {
          await bridge.rememberOutgoing(unsaved.map((item) => ({
            client_id: item.clientId,
            text: item.text,
          })));
          for (const item of unsaved) item.saved = true;
          renderOutgoing();
        } catch {
          for (const item of unsaved) {
            if (item.saved || item.acked) continue;
            item.failed = true;
            item.inflight = false;
          }
          renderOutgoing();
          return;
        }
      }
      try {
        const response = await fetch("/api/messages", {
          method: "POST",
          keepalive: true,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            messages: batch.map((item) => ({ text: item.text, client_id: item.clientId })),
          }),
        });
        if (!response.ok) throw new Error("send failed");
        for (const item of batch) {
          item.acked = true;
          item.saved = true;
        }
        await refresh();
        if (deliverableMessages().length) void deliverQueue();
      } catch {
        for (const item of batch) {
          if (item.acked) continue;
          item.inflight = false;
          if (!item.saved) item.failed = true;
        }
        renderOutgoing();
      }
    }
    window.addEventListener("pagehide", () => {
      const pending = pendingMessages();
      if (!pending.length) return;
      const bridge = window.regenic;
      const unsaved = pending.filter((item) => !item.saved);
      if (unsaved.length && bridge && typeof bridge.rememberOutgoing === "function") {
        const saving = bridge.rememberOutgoing(unsaved.map((item) => ({
          client_id: item.clientId,
          text: item.text,
        })));
        if (saving && typeof saving.catch === "function") saving.catch(() => {});
      }
      fetch("/api/messages", {
        method: "POST",
        keepalive: true,
        headers: { "content-type": "application/json" },
        body: queueBody(),
      });
    });
    function renderOutgoing() {
      for (const node of chat.querySelectorAll("[data-outgoing]")) node.remove();
      for (const item of outgoing) {
        if ([...chat.querySelectorAll("[data-client]")].some((node) => node.getAttribute("data-client") === item.clientId)) {
          continue;
        }
        const node = document.createElement("div");
        node.className = "bubble user";
        node.dataset.outgoing = item.clientId;
        node.textContent = item.text;
        if (item.failed) {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "quiet";
          retry.textContent = "没有发出去，重试";
          retry.onclick = () => {
            item.failed = false;
            renderOutgoing();
            void deliverQueue();
          };
          node.appendChild(retry);
        } else {
          const note = document.createElement("span");
          note.className = "note";
          const earlierFailed = outgoing.slice(0, outgoing.indexOf(item)).some((earlier) => !earlier.acked && earlier.failed);
          note.textContent = earlierFailed ? "等前面的消息" : (item.saved ? "已交给应用" : "正在保存");
          node.appendChild(note);
        }
        chat.appendChild(node);
      }
    }
    chat.onclick = async (event) => {
      const button = event.target.closest("button[data-act]");
      if (!button) return;
      if (button.dataset.act === "stop") {
        button.disabled = true;
        await fetch("/api/tasks/" + encodeURIComponent(button.dataset.task || "") + "/stop", { method: "POST" });
        await refresh();
        return;
      }
      const card = button.closest("[data-card]");
      if (button.dataset.act === "suggest") {
        const text = (button.dataset.text || "").trim();
        if (!text || !ready) return;
        button.disabled = true;
        outgoing.push({
          clientId: crypto.randomUUID(),
          text,
          failed: false,
          inflight: false,
          acked: false,
          saved: false,
        });
        renderOutgoing();
        void deliverQueue();
        if (card) {
          await fetch("/api/cards/" + card.dataset.card + "/dismiss", { method: "POST" });
        }
        await refresh();
        return;
      }
      if (button.dataset.act === "thread") {
        const threadId = card.dataset.thread || "";
        const bridge = window.regenic;
        if (threadId && bridge && typeof bridge.openRecord === "function") {
          bridge.openRecord({ target: "thread", record_id: threadId, thread_id: threadId });
        }
        return;
      }
      const path = "/api/cards/" + card.dataset.card + "/" + button.dataset.act;
      const answers = [...card.querySelectorAll("[data-question]")].map((item) => {
        const field = item.querySelector("input[data-custom]");
        const custom = field ? field.value.trim() : "";
        return {
          id: item.dataset.question,
          selected: [...item.querySelectorAll("input:checked")].map((input) => input.value),
          ...(custom ? { custom } : {}),
        };
      });
      if (button.dataset.act === "answer") {
        const problems = validateAnswers([...card.querySelectorAll("[data-question]")].map((item) => ({
          id: item.dataset.question,
          options: [...item.querySelectorAll("input[type=radio], input[type=checkbox]")].map((input) => input.value),
          multi: Boolean(item.querySelector("input[type=checkbox]")),
          custom: Boolean(item.querySelector("input[data-custom]")),
        })), answers);
        if (problems.length) {
          let note = card.querySelector(".note");
          if (!note) {
            note = document.createElement("div");
            note.className = "note";
            card.insertBefore(note, card.firstChild);
          }
          note.textContent = problems.join("；");
          return;
        }
      }
      await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ answers }),
      });
      await refresh();
    };
    async function refresh() {
      const nearBottom = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 100;
      const state = await (await fetch("/api/state")).json();
      const interactive = state.executors.filter((item) => item.interactive);
      missingExecutor.hidden = interactive.length > 0;
      executor.hidden = interactive.length === 0;
      const options = interactive.map((item) =>
        '<option value="' + escapeAttr(item.id) + '">' + escapeText(item.label) + "</option>"
      ).join("");
      if (executor.getAttribute("data-markup") !== options) {
        const known = executor.value;
        executor.innerHTML = options;
        executor.setAttribute("data-markup", options);
        if ([...executor.options].some((option) => option.value === (known || state.executor_id))) {
          executor.value = known || state.executor_id;
        }
      }
      known = state.bubbles;
      ready = true;
      sendButton.disabled = false;
      sendWait.hidden = true;
      retainCardChoices(chat, state.tasks.map((task) => {
        const stop = task.status === "running"
          ? ' <button class="quiet" data-act="stop" data-task="' + escapeAttr(task.id) + '" type="button">停止</button>'
          : "";
        return '<div class="task">' + escapeText(task.title) + " · " + escapeText(task.status_line || task.status) + stop + "</div>";
      }).join("") + state.bubbles.map((bubble) => renderBubble(bubble, state.cards)).join(""));
      outgoing = outgoing.filter((item) => !state.bubbles.some((bubble) => bubble.client_id === item.clientId));
      renderOutgoing();
      if (nearBottom) conversation.scrollTop = conversation.scrollHeight;
      const nextMemory = "<h2>关于</h2><pre>" + escapeText(state.memory.about || "（空）")
        + "</pre><h2>规则</h2><pre>" + escapeText(state.memory.rules || "（空）")
        + "</pre><h2>今天</h2><pre>" + escapeText(state.memory.log || "（空）") + "</pre>";
      if (memory.getAttribute("data-markup") !== nextMemory) {
        memory.innerHTML = nextMemory;
        memory.setAttribute("data-markup", nextMemory);
      }
    }
    function renderBubble(bubble, cards) {
      const card = cards.find((item) => item.bubble_id === bubble.id);
      // Older welcome messages may contain a stale executor warning; the live banner owns this state.
      const body = card && card.type === "starter"
        ? bubble.body.replace(/\\n*还没有能对话的执行器。去应用里装一个 Agent，你留下的话会在它就绪后接着处理。/, "")
        : bubble.body;
      const klass = bubble.role === "user" ? "user" : "agent";
      const note = bubble.note ? '<span class="note">' + escapeText(bubble.note) + "</span>" : "";
      const client = bubble.client_id ? ' data-client="' + escapeAttr(bubble.client_id) + '"' : "";
      if (!card) return '<div class="bubble ' + klass + '"' + client + ">" + escapeText(body) + note + "</div>";
      const thread = card.payload && card.payload.thread_id
        ? ' data-thread="' + escapeAttr(card.payload.thread_id) + '"'
        : "";
      return '<div class="bubble card" data-card="' + escapeAttr(card.id) + '"' + thread + '><div>'
        + escapeText(body) + "</div>" + renderCard(card) + "</div>";
    }
    function renderCard(card) {
      if (card.type === "starter") {
        if (card.status !== "open") return "";
        const suggestions = card.payload && card.payload.suggestions ? card.payload.suggestions : [];
        return suggestions.map((text) =>
          '<button data-act="suggest" data-text="' + escapeAttr(text) + '" type="button">'
          + escapeText(text) + "</button>"
        ).join(" ");
      }
      const notice = card.payload && card.payload.notice
        ? '<div class="note">' + escapeText(card.payload.notice) + "</div>"
        : "";
      if (card.status !== "open" && card.status !== "failed") {
        const openThread = card.type === "send" && card.status === "checking" && card.payload && card.payload.review
          ? ' <button class="quiet" data-act="thread" type="button">查看原会话</button>'
          : "";
        return "<div>" + escapeText(statusLabel(card)) + "</div>" + notice + openThread;
      }
      if (card.type === "send") {
        return notice + "<p>" + escapeText(card.payload.text || "") + '</p><button data-act="confirm" type="button">发送</button> <button class="quiet" data-act="cancel" type="button">不发</button>';
      }
      const items = card.payload && card.payload.items && card.payload.items.length
        ? card.payload.items
        : [{
          id: "choice",
          prompt: card.payload.question || card.payload.prompt || "",
          options: card.payload.options || [],
          multi: false,
          custom: !(card.payload.options || []).length,
        }];
      return notice + items.map((item) => {
        const options = item.options || [];
        const multi = item.multi === true;
        const custom = item.custom === true || options.length === 0;
        const choices = options.map((option) =>
          '<label><input type="' + (multi ? "checkbox" : "radio") + '" name="'
          + escapeAttr(card.id + ":" + item.id) + '" value="' + escapeAttr(option) + '"> '
          + escapeText(option) + "</label>"
        ).join(" ");
        const field = custom
          ? '<input data-custom type="text" value="" placeholder="' + (options.length ? "其他" : "填写回答") + '">'
          : "";
        return '<div data-question="' + escapeAttr(item.id) + '"><div>' + escapeText(item.prompt || "")
          + "</div>" + choices + field + "</div>";
      }).join("") + '<button data-act="answer" type="button">回答</button>';
    }
    function statusLabel(card) {
      if (card.type !== "question") {
        if (card.status === "done") return "已发送";
        if (card.status === "cancelled") return "已取消";
        if (card.status === "submitting") return "正在发送";
        if (card.status === "checking") return card.payload && card.payload.review ? "结果还没确认" : "正在重试";
        return card.status;
      }
      const labels = {
        checking: "正在核对",
        submitting: "正在核对",
        continuing: "已收到，正在继续任务",
        done: "已回答",
        expired: "这道题已经结束",
        cancelled: "已取消",
      };
      return labels[card.status] || card.status;
    }
    function escapeText(value) {
      return String(value ?? "").replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]));
    }
    function escapeAttr(value) { return escapeText(value).replace(/"/g, "&quot;"); }
    async function update() {
      try {
        const wasReady = ready;
        await refresh();
        if (!wasReady) conversation.scrollTop = conversation.scrollHeight;
      } catch {
        sendWait.hidden = false;
        sendWait.textContent = "连接中断，正在重试…";
      }
    }
    update();
    setInterval(update, 1000);
  </script>
</body>
</html>`;
}
