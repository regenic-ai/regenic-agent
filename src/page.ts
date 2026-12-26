import { MEMORY_LIMITS } from "./memory";
import { validateAnswers } from "./questions";
import { AGENT_PAGE_CSS } from "./page-style";
import { renderRich } from "./rich-text";
import { renderScheduleCard } from "./schedule-card";
import { renderSourceSession, stepKind } from "./source-session";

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
  const open: string[] = [];
  for (const details of chat.querySelectorAll("details[open]")) {
    const key = details.getAttribute("data-progress");
    if (key) open.push(key);
  }
  const doc = (chat as { ownerDocument?: RetainDocument }).ownerDocument;
  const active = doc && doc.activeElement ? doc.activeElement : null;
  const draft = doc && doc.getElementById ? doc.getElementById("draft") : null;
  const draftFocused = Boolean(active && draft && active === draft);
  const draftStart = draftFocused && active && typeof active.selectionStart === "number" ? active.selectionStart : null;
  const draftEnd = draftFocused && active && typeof active.selectionEnd === "number" ? active.selectionEnd : null;
  const customHost = active && active !== draft ? active : null;
  const customQuestion = customHost && customHost.getAttribute("data-custom") != null ? customHost.closest("[data-question]") : null;
  const customCard = customHost && customQuestion ? customHost.closest("[data-card]") : null;
  const focusCustom = customCard && customQuestion
    && customCard.getAttribute("data-card") && customQuestion.getAttribute("data-question")
    ? { card: customCard.getAttribute("data-card") ?? "", question: customQuestion.getAttribute("data-question") ?? "" }
    : null;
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
  for (const key of open) {
    const details = chat.querySelector('details[data-progress="' + quoted(key) + '"]') as { open?: boolean } | null;
    if (details) details.open = true;
  }
  if (draftFocused && draft) {
    if (typeof draft.focus === "function") draft.focus();
    if (draftStart != null && draftEnd != null && typeof draft.setSelectionRange === "function") {
      draft.setSelectionRange(draftStart, draftEnd);
    }
  }
  if (focusCustom) {
    const question = locate(focusCustom);
    const field = question ? question.querySelector("input[data-custom]") as { focus?: () => void } | null : null;
    if (field && typeof field.focus === "function") field.focus();
  }
}

interface RetainDocument {
  activeElement: null | {
    selectionStart?: number | null;
    selectionEnd?: number | null;
    getAttribute(name: string): string | null;
    closest(selector: string): { getAttribute(name: string): string | null } | null;
    focus?: () => void;
    setSelectionRange?: (start: number, end: number) => void;
  };
  getElementById(id: string): null | {
    focus?: () => void;
    setSelectionRange?: (start: number, end: number) => void;
  };
}

const ICON_NEW = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8.5 2.5H4A1.5 1.5 0 0 0 2.5 4v8A1.5 1.5 0 0 0 4 13.5h8a1.5 1.5 0 0 0 1.5-1.5V7.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="m12.2 2.3 1.5 1.5L8 9.5l-2 .5.5-2 5.7-5.7Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
const ICON_SIDE = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M6 2.8v10.4" stroke="currentColor" stroke-width="1.4"/></svg>';
const ICON_MEMORY = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h8a.5.5 0 0 1 .5.5v10.6a.3.3 0 0 1-.5.2L8 11l-4 2.8a.3.3 0 0 1-.5-.2V3a.5.5 0 0 1 .5-.5Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';

export function agentPageHtml(): string {
  return `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>助手</title>
  <style>
${AGENT_PAGE_CSS}  </style>
</head>
<body>
  <aside id="sidebar" aria-label="对话列表">
    <div class="side-top">
      <span class="side-brand">助手</span>
      <button class="icon-button" id="side-hide" type="button" aria-label="收起侧栏">${ICON_SIDE}</button>
    </div>
    <div class="side-scroll">
      <div class="side-list"><div class="side-item"><button data-nav="new" type="button">${ICON_NEW}<span class="item-title">新对话</span></button></div></div>
      <div class="side-label">对话</div>
      <nav class="side-list" id="threads" aria-label="对话"></nav>
      <div id="sources-section" hidden>
        <div class="side-label">执行记录</div>
        <nav class="side-list" id="sources" aria-label="执行记录"></nav>
      </div>
    </div>
    <div class="side-foot"><button class="icon-button" id="memory-toggle" type="button" aria-expanded="false" aria-controls="memory">${ICON_MEMORY}记忆</button></div>
  </aside>
  <div id="side-scrim"></div>
  <div class="main">
    <header>
      <button class="icon-button" id="side-show" type="button" aria-label="展开侧栏">${ICON_SIDE}</button>
      <div id="view-title">新对话</div>
      <div class="view-actions"><button class="quiet" id="view-open" type="button" hidden>打开原会话</button></div>
    </header>
    <div class="conversation" id="conversation">
      <div class="content">
        <section id="memory" hidden>
          <p class="memory-lead">你写的三段会写进提示词。今天的记录和这一轮之前的对话放在后面的 CONTEXT 里，有变化才附上。对话里让助手记住的话也会写到这里。</p>
          <h2 class="memory-layer">你写的</h2>
          <div class="memory-field"><span class="memory-head"><span class="memory-name">助手设定</span><span class="memory-tools"><button class="memory-link" id="memory-role-reset" type="button">恢复默认</button><span class="memory-count" data-count="role"></span></span></span><span class="memory-hint">角色和说话方式，可以恢复默认</span><textarea data-memory="role" data-limit="${MEMORY_LIMITS.role}" rows="3" aria-label="助手设定"></textarea></div>
          <label class="memory-field"><span class="memory-head"><span class="memory-name">关于你</span><span class="memory-count" data-count="about"></span></span><span class="memory-hint">称呼、时区、工作背景</span><textarea data-memory="about" data-limit="${MEMORY_LIMITS.about}" rows="4" placeholder="例如：叫我阿年；时区 Asia/Shanghai" aria-label="关于你"></textarea></label>
          <label class="memory-field"><span class="memory-head"><span class="memory-name">规则</span><span class="memory-count" data-count="rules"></span></span><span class="memory-hint">一行一条，执行器一直遵守</span><textarea data-memory="rules" data-limit="${MEMORY_LIMITS.rules}" rows="6" placeholder="例如：先给结论；对外发消息前先给我确认" aria-label="规则"></textarea></label>
          <h2 class="memory-layer">每轮变化</h2>
          <label class="memory-field"><span class="memory-head"><span class="memory-name">今天</span><span class="memory-count" data-count="log"></span></span><span class="memory-hint">今天做过的事，明天换一页，放进 CONTEXT 的 today</span><textarea data-memory="log" data-limit="${MEMORY_LIMITS.log}" rows="4" placeholder="例如：- 汇总了本周发票" aria-label="今天"></textarea></label>
          <div class="memory-recent" id="memory-recent" hidden><span class="memory-name">助手最近记下</span><ul></ul></div>
          <details class="memory-preview"><summary>查看执行器收到的提示</summary><div id="memory-prompt"></div></details>
          <div class="memory-actions">
            <span id="memory-status" class="note" role="status"></span>
            <button class="quiet" id="memory-cancel" type="button" disabled>还原</button>
            <button id="memory-save" type="button" disabled>保存</button>
          </div>
        </section>
        <div class="notice" id="missing-executor" hidden role="status"><strong>还没有可用的 Agent。</strong>在「应用」中安装后，留下的消息会自动处理。</div>
        <div class="notice" id="chat-only-executor" hidden role="status"><strong>这个执行器接不上助手的工具。</strong>提问、定时和记忆需要支持客户端工具的执行器。它自己的命令和检索仍可使用。</div>
        <main id="chat" aria-label="对话"></main>
      </div>
    </div>
    <div id="action-feedback" role="alert" class="notice" hidden></div>
    <div class="composer-wrap"><button id="jump-latest" class="quiet" type="button" hidden aria-label="回到最新"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.4V12.6M3.8 8.6 8 12.8l4.2-4.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button><form id="composer">
      <textarea id="draft" aria-label="输入消息" placeholder="发消息…" rows="1"></textarea>
      <div class="composer-bottom">
        <div class="composer-tools">
          <select id="executor" aria-label="选择执行器" hidden></select>
          <button id="schedule-scope" class="quiet" type="button" hidden></button>
          <span id="send-wait" class="note" role="status">正在连接…</span>
        </div>
        <button id="send" type="submit" disabled aria-label="发送"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3.4M3.8 7.4 8 3.2l4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      </div>
    </form></div>
  </div>
  <script>
    const retainCardChoices = ${retainCardChoices.toString()};
    const validateAnswers = ${validateAnswers.toString()};
    const renderScheduleCard = ${renderScheduleCard.toString()};
    const stepKind = ${stepKind.toString()};
    const renderSourceSession = ${renderSourceSession.toString()};
    const renderRich = ${renderRich.toString()};
    const seenProgress = new Set();
    const chat = document.querySelector("#chat");
    const memory = document.querySelector("#memory");
    const executor = document.querySelector("#executor");
    const draft = document.querySelector("#draft");
    const conversation = document.querySelector("#conversation");
    const missingExecutor = document.querySelector("#missing-executor");
    const chatOnlyExecutor = document.querySelector("#chat-only-executor");
    const memoryToggle = document.querySelector("#memory-toggle");
    const sidebar = document.querySelector("#sidebar");
    const threadList = document.querySelector("#threads");
    const sourceList = document.querySelector("#sources");
    const sourcesSection = document.querySelector("#sources-section");
    const viewTitle = document.querySelector("#view-title");
    const viewOpen = document.querySelector("#view-open");
    const composerWrap = document.querySelector(".composer-wrap");
    const bridge = window.regenic;
    function applyTheme(theme) { document.documentElement.dataset.theme = theme && theme.mode === "dark" ? "dark" : "light"; }
    if (bridge && typeof bridge.theme === "function") applyTheme(bridge.theme());
    if (bridge && typeof bridge.onThemeChange === "function") bridge.onThemeChange(applyTheme);
    /** What the main column shows: one conversation, or one executor session's records. */
    let view = { kind: "chat", id: null, fresh: false, thread: "" };
    let lastState = null;
    let paintedView = "";
    let appliedRevision = 0;
    /** Resolves once the server has switched to the conversation being opened. */
    let activating = null;
    let switchSeq = 0;
    const rich = (text) => renderRich(text, escapeText, escapeAttr);
    function fitDraft() {
      draft.style.height = "auto";
      const next = Math.min(draft.scrollHeight, 200);
      draft.style.height = next + "px";
      draft.style.overflowY = draft.scrollHeight > 200 ? "auto" : "hidden";
    }
    draft.focus();
    fitDraft();
    draft.addEventListener("input", fitDraft);
    document.querySelector("#composer").addEventListener("click", (event) => {
      const target = event.target;
      if (target === event.currentTarget || target.classList.contains("composer-bottom") || target.classList.contains("composer-tools")) draft.focus();
    });
    draft.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        document.querySelector("#composer").requestSubmit();
      }
    });
    let memoryDirty = false;
    const memoryFields = () => [...memory.querySelectorAll("[data-memory]")];
    const SECTION_SOURCE = { system: "系统", user: "你写的", turn: "每轮变化" };
    const MEMORY_KIND = { about: "关于你", rule: "规则", log: "今天" };
    let previewSeq = 0;
    let previewTimer = 0;
    function renderPreview(sections) {
      const prompt = document.querySelector("#memory-prompt");
      prompt.replaceChildren(...(sections || []).map((section) => {
        const block = document.createElement("div");
        block.className = "prompt-section";
        block.dataset.source = section.source;
        const tag = document.createElement(section.field ? "button" : "span");
        tag.className = "prompt-source";
        tag.textContent = SECTION_SOURCE[section.source] || "";
        if (section.field) {
          tag.type = "button";
          tag.title = "编辑这一段";
          tag.onclick = () => {
            const field = memory.querySelector('[data-memory="' + section.field + '"]');
            if (field) field.focus();
          };
        }
        const text = document.createElement("pre");
        text.textContent = section.text;
        block.append(tag, text);
        return block;
      }));
    }
    function renderRecent(entries) {
      const recent = document.querySelector("#memory-recent");
      const list = recent.querySelector("ul");
      recent.hidden = !entries || entries.length === 0;
      list.replaceChildren(...(entries || []).slice().reverse().map((entry) => {
        const item = document.createElement("li");
        const kind = document.createElement("span");
        kind.className = "memory-recent-kind";
        kind.textContent = MEMORY_KIND[entry.kind] || entry.kind;
        const line = document.createElement("span");
        line.className = "memory-recent-line";
        line.textContent = entry.line;
        const undo = document.createElement("button");
        undo.type = "button";
        undo.className = "memory-link";
        undo.textContent = "撤销";
        undo.disabled = memoryDirty;
        undo.title = memoryDirty ? "先保存或还原当前修改" : "从记忆里删掉这一行";
        undo.onclick = () => { void forgetMemory(entry.id); };
        item.append(kind, line, undo);
        return item;
      }));
    }
    function fillMemory(state) {
      if (!state || !state.memory) return;
      for (const field of memoryFields()) {
        const next = state.memory[field.dataset.memory] || "";
        if (field.value !== next) field.value = next;
      }
      previewSeq += 1;
      renderPreview(state.memory.preview);
      memoryDirty = false;
      renderRecent(state.memory.recent);
      syncMemorySave();
    }
    function memoryDraft() {
      return Object.fromEntries(memoryFields().map((field) => [field.dataset.memory, field.value]));
    }
    async function previewDraft() {
      const seq = ++previewSeq;
      const response = await fetch("/api/memory/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(memoryDraft()),
      }).catch(() => null);
      if (!response || !response.ok || seq !== previewSeq) return;
      const body = await response.json();
      if (seq === previewSeq) renderPreview(body.preview);
    }
    async function forgetMemory(id) {
      if (memoryDirty) return;
      const response = await fetch("/api/memory/forget", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!response.ok) {
        memoryStatus("没有撤销成功，可以再试一次");
        return;
      }
      lastState = await response.json();
      fillMemory(lastState);
      memoryStatus("已撤销，下一轮开始生效");
    }
    function syncMemoryCounts() {
      for (const field of memoryFields()) {
        const count = memory.querySelector('[data-count="' + field.dataset.memory + '"]');
        if (!count) continue;
        const limit = Number(field.dataset.limit) || 0;
        const length = field.value.trim().length;
        count.textContent = length + " / " + limit;
        count.classList.toggle("is-over", length > limit);
        count.title = length > limit ? "超出的部分不会交给执行器，只保留最后 " + limit + " 字" : "";
      }
    }
    function memoryStatus(text) {
      const status = document.querySelector("#memory-status");
      if (status) status.textContent = text;
    }
    function syncMemorySave() {
      document.querySelector("#memory-save").disabled = !memoryDirty;
      document.querySelector("#memory-cancel").disabled = !memoryDirty;
      syncMemoryCounts();
    }
    function setMemoryOpen(open) {
      memory.hidden = !open;
      chat.hidden = open;
      memoryToggle.setAttribute("aria-expanded", String(open));
      if (open) {
        document.body.classList.remove("side-open");
        syncSideButtons();
        if (!memoryDirty) {
          fillMemory(lastState);
          memoryStatus("");
        }
        conversation.scrollTop = 0;
        viewTitle.textContent = "记忆";
        viewTitle.classList.remove("is-editable");
        composerWrap.hidden = true;
        missingExecutor.hidden = true;
        const first = memory.querySelector("[data-memory]");
        if (first) first.focus();
      } else {
        composerWrap.hidden = view.kind !== "chat";
        paint();
        if (view.kind === "chat") draft.focus();
      }
    }
    memoryToggle.onclick = () => setMemoryOpen(memory.hidden);
    memory.addEventListener("input", () => {
      memoryDirty = true;
      syncMemorySave();
      renderRecent(lastState && lastState.memory ? lastState.memory.recent : []);
      memoryStatus("有未保存的修改");
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => { void previewDraft(); }, 250);
    });
    document.querySelector("#memory-role-reset").onclick = () => {
      const role = memory.querySelector('[data-memory="role"]');
      if (!role || !lastState || !lastState.memory || role.value === lastState.memory.default_role) return;
      role.value = lastState.memory.default_role;
      role.dispatchEvent(new Event("input", { bubbles: true }));
    };
    document.querySelector("#memory-cancel").onclick = () => {
      fillMemory(lastState);
      memoryStatus("已还原到上次保存的内容");
    };
    async function saveMemory() {
      if (!memoryDirty) return;
      const response = await fetch("/api/memory", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(memoryDraft()),
      });
      if (!response.ok) {
        memoryStatus("没有保存成功，内容还在，可以再试一次");
        return;
      }
      lastState = await response.json();
      fillMemory(lastState);
      memoryStatus("已保存，下一轮开始生效");
    }
    document.querySelector("#memory-save").onclick = () => { void saveMemory(); };
    memory.addEventListener("keydown", (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "s") {
        event.preventDefault();
        void saveMemory();
      }
    });
    const feedback = document.querySelector("#action-feedback");
    const pendingCards = new Set();
    let switchingAgent = false;
    let awaitingState = false;
    let revision = 0;
    function report(message) {
      feedback.textContent = message;
      feedback.hidden = !message;
    }
    async function post(path, body) {
      const response = await fetch(path, {
        method: "POST", headers: { "content-type": "application/json" },
        body, signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.error?.message || "操作未成功，请查看最新状态");
      }
    }
    executor.onchange = async () => {
      const chosen = executor.value;
      const id = view.id;
      switchingAgent = true;
      report("");
      paint();
      try {
        await post("/api/executor", JSON.stringify({ executor_id: chosen, conversation_id: id }));
      } catch (error) {
        if (id === view.id) report("切换未确认，请核对当前 Agent。" + error.message);
      } finally {
        awaitingState = true;
        appliedRevision = ++revision;
        switchingAgent = false;
        await update();
      }
    };
    const narrow = () => window.innerWidth <= 760;
    function syncSideButtons() {
      const shown = narrow() ? document.body.classList.contains("side-open") : !document.body.classList.contains("side-collapsed");
      document.querySelector("#side-show").hidden = shown;
    }
    document.querySelector("#side-hide").onclick = () => {
      document.body.classList.remove("side-open");
      if (!narrow()) document.body.classList.add("side-collapsed");
      syncSideButtons();
    };
    document.querySelector("#side-show").onclick = () => {
      if (narrow()) document.body.classList.add("side-open");
      else document.body.classList.remove("side-collapsed");
      syncSideButtons();
    };
    document.querySelector("#side-scrim").onclick = () => {
      document.body.classList.remove("side-open");
      syncSideButtons();
    };
    window.addEventListener("resize", syncSideButtons);
    syncSideButtons();
    const drafts = new Map();
    async function openChat(id, fresh) {
      if (view.id) {
        if (draft.value || scheduleDraftRef) drafts.set(view.id, { value: draft.value, ref: scheduleDraftRef, title: scheduleScope.textContent });
        else drafts.delete(view.id);
      }
      const seq = ++switchSeq;
      activating = null;
      report("");
      if (!memory.hidden) setMemoryOpen(false);
      view = { kind: "chat", id, fresh, thread: "" };
      clearScheduleScope();
      const saved = drafts.get(id);
      drafts.delete(id);
      draft.value = saved?.value || "";
      if (saved?.ref) {
        scheduleDraftRef = saved.ref;
        scheduleScope.textContent = saved.title;
        scheduleScope.hidden = false;
      }
      fitDraft();
      document.body.classList.remove("side-open");
      syncSideButtons();
      paint();
      draft.focus();
      activating = post("/api/conversations/" + encodeURIComponent(id) + "/activate");
      paint();
      try {
        await activating;
      } catch {
        if (seq === switchSeq) report("无法打开对话，请重新选择。");
      } finally {
        if (seq === switchSeq) {
          activating = null;
          await update();
          paint();
        }
      }
    }
    function openSource(threadId) {
      if (!memory.hidden) setMemoryOpen(false);
      view = { kind: "source", id: view.id, fresh: view.fresh, thread: threadId };
      document.body.classList.remove("side-open");
      syncSideButtons();
      paint();
    }
    sidebar.onclick = async (event) => {
      const button = event.target.closest("button[data-nav]");
      if (!button) return;
      const nav = button.dataset.nav;
      if (nav === "new") {
        openChat("c-" + crypto.randomUUID(), true);
        return;
      }
      if (nav === "chat") {
        openChat(button.dataset.id || "", false);
        return;
      }
      if (nav === "source") {
        openSource(button.dataset.thread || "");
        return;
      }
      if (nav === "archive") {
        const id = button.dataset.id || "";
        button.disabled = true;
        await fetch("/api/conversations/" + encodeURIComponent(id) + "/archive", { method: "POST" });
        if (view.kind === "chat" && view.id === id) openChat("c-" + crypto.randomUUID(), true);
        await refresh();
      }
    };
    viewTitle.onclick = () => {
      if (!viewTitle.classList.contains("is-editable") || viewTitle.isContentEditable) return;
      viewTitle.contentEditable = "true";
      viewTitle.focus();
      document.getSelection().selectAllChildren(viewTitle);
    };
    async function saveTitle() {
      if (!viewTitle.isContentEditable) return;
      viewTitle.contentEditable = "false";
      const title = viewTitle.textContent.trim();
      if (view.kind !== "chat" || view.fresh) return;
      await fetch("/api/conversations/" + encodeURIComponent(view.id) + "/rename", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      });
      await refresh();
    }
    viewTitle.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        void saveTitle();
      }
      if (event.key === "Escape") {
        viewTitle.contentEditable = "false";
        paint();
      }
    });
    viewTitle.addEventListener("blur", () => { void saveTitle(); });
    viewOpen.onclick = () => {
      if (view.thread && bridge && typeof bridge.openRecord === "function") {
        bridge.openRecord({ target: "thread", record_id: view.thread, thread_id: view.thread });
      }
    };
    const sendButton = document.querySelector("#send");
    const sendWait = document.querySelector("#send-wait");
    let known = [];
    let outgoing = [];
    let ready = false;
    let scheduleDraftRef = "";
    const scheduleScope = document.querySelector("#schedule-scope");
    const clearScheduleScope = () => {
      scheduleDraftRef = "";
      scheduleScope.hidden = true;
      scheduleScope.textContent = "";
      draft.placeholder = "发消息…";
    };
    scheduleScope.onclick = clearScheduleScope;
    document.querySelector("#composer").onsubmit = (event) => {
      event.preventDefault();
      const text = draft.value.trim();
      if (!text || !ready) return;
      outgoing.push({
        clientId: crypto.randomUUID(),
        text,
        conversationId: view.id,
        executorId: lastState.executor_id,
        ...(scheduleDraftRef ? { scheduleRef: scheduleDraftRef } : {}),
        failed: false,
        inflight: false,
        acked: false,
        saved: false,
      });
      view.fresh = false;
      clearScheduleScope();
      draft.value = "";
      fitDraft();
      renderOutgoing();
      conversation.scrollTop = conversation.scrollHeight;
      void deliverQueue();
    };
    function pendingMessages() {
      return outgoing.filter((item) => !item.acked);
    }
    function queueBody(group) {
      return JSON.stringify({
        conversation_id: group[0] ? group[0].conversationId : undefined,
        executor_id: group[0]?.executorId || undefined,
        messages: group.map((item) => ({
          text: item.text,
          client_id: item.clientId,
          ...(item.scheduleRef ? { schedule_ref: item.scheduleRef } : {}),
        })),
      });
    }
    /** One request carries one conversation, in send order. */
    function deliverableMessages() {
      const batch = [];
      for (const item of outgoing) {
        if (item.acked) continue;
        if (item.failed) break;
        if (batch.length && (item.conversationId !== batch[0].conversationId || item.executorId !== batch[0].executorId)) break;
        batch.push(item);
      }
      return batch;
    }
    async function deliverQueue() {
      if (activating) await activating.catch(() => {});
      const batch = deliverableMessages();
      if (!batch.length) return;
      for (const item of batch) item.inflight = true;
      renderOutgoing();
      const bridge = window.regenic;
      const unsaved = batch.filter((item) => !item.saved);
      if (unsaved.length && bridge && typeof bridge.rememberOutgoing === "function") {
        try {
          await bridge.rememberOutgoing(unsaved.map((item) => ({
            conversation_id: item.conversationId || undefined, executor_id: item.executorId || undefined,
            client_id: item.clientId,
            text: item.text,
            ...(item.scheduleRef ? { schedule_ref: item.scheduleRef } : {}),
          })));
          for (const item of unsaved) item.saved = true;
          renderOutgoing();
        } catch {
          // The host journal is a copy. This process stores the message when
          // /api/messages is accepted, including when the kernel owns the data
          // directory and the desktop cannot write that copy.
        }
      }
      try {
        const response = await fetch("/api/messages", {
          method: "POST",
          keepalive: true,
          headers: { "content-type": "application/json" },
          body: queueBody(batch),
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
          conversation_id: item.conversationId || undefined, executor_id: item.executorId || undefined,
          client_id: item.clientId,
          text: item.text,
          ...(item.scheduleRef ? { schedule_ref: item.scheduleRef } : {}),
        })));
        if (saving && typeof saving.catch === "function") saving.catch(() => {});
      }
      const groups = [];
      for (const item of pending) {
        const last = groups[groups.length - 1];
        if (last && last[0].conversationId === item.conversationId && last[0].executorId === item.executorId) last.push(item);
        else groups.push([item]);
      }
      for (const group of groups) {
        fetch("/api/messages", {
          method: "POST",
          keepalive: true,
          headers: { "content-type": "application/json" },
          body: queueBody(group),
        });
      }
    });
    function renderOutgoing() {
      for (const node of chat.querySelectorAll("[data-outgoing]")) node.remove();
      if (view.kind !== "chat") return;
      for (const item of outgoing) {
        if (item.conversationId !== view.id) continue;
        if ([...chat.querySelectorAll("[data-client]")].some((node) => node.getAttribute("data-client") === item.clientId)) {
          continue;
        }
        const empty = chat.querySelector(".empty");
        if (empty) empty.remove();
        const node = document.createElement("div");
        node.className = "outgoing";
        node.dataset.outgoing = item.clientId;
        const bubble = document.createElement("div");
        bubble.className = "bubble user";
        bubble.textContent = item.text;
        node.appendChild(bubble);
        if (item.failed) {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "retry";
          retry.textContent = "发送失败，重试";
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
          note.textContent = earlierFailed ? "排队中" : (item.saved ? "已发送" : "发送中");
          node.appendChild(note);
        }
        chat.appendChild(node);
      }
    }
    chat.addEventListener("keydown", (event) => {
      const field = event.target.closest && event.target.closest("input[data-custom]");
      if (!field || event.key !== "Enter" || event.isComposing) return;
      const card = field.closest("[data-card]");
      const submit = card && card.querySelector('button[data-act="answer"]');
      if (!submit) return;
      event.preventDefault();
      submit.click();
    });
    chat.onclick = async (event) => {
      const button = event.target.closest("button[data-act]");
      if (!button) return;
      if (button.dataset.act === "restore-draft") {
        const original = known.find((entry) => entry.id === button.dataset.bubble);
        if (!original || !inConversation(lastState, original)) return;
        if (draft.value.trim()) return report("请先保存或发送当前草稿。");
        if (original.target_executor_id && original.target_executor_id !== lastState.executor_id) {
          return report("请先切回这条消息原来的 Agent。");
        }
        clearScheduleScope();
        draft.value = original.body;
        scheduleDraftRef = original.schedule_ref || "";
        if (scheduleDraftRef) {
          scheduleScope.hidden = false;
          scheduleScope.textContent = "原定时任务 ×";
        }
        fitDraft();
        draft.focus();
        report("已填入草稿。请先核对原任务是否已执行，再决定是否发送。");
        return;
      }
      if (button.dataset.act === "stop") {
        button.disabled = true;
        await submitAction(button, "/api/tasks/" + encodeURIComponent(button.dataset.task || "") + "/stop");
        return;
      }
      if (button.dataset.act === "stop-turn") {
        button.disabled = true;
        await submitAction(button, "/api/turns/" + encodeURIComponent(button.dataset.bubble || "") + "/stop");
        return;
      }
      if (button.dataset.act === "wait-queued") {
        return;
      }
      if (button.dataset.act === "copy-source") {
        const reply = button.closest(".source-reply");
        const body = reply ? reply.querySelector(".source-text").innerText : "";
        const text = body && reply.dataset.heading ? reply.dataset.heading + "\\n" + body : body;
        if (!text) return;
        let copied = false;
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {
          const field = document.createElement("textarea");
          field.value = text;
          field.style.position = "fixed";
          field.style.opacity = "0";
          document.body.appendChild(field);
          field.select();
          copied = document.execCommand("copy");
          field.remove();
        }
        button.textContent = copied ? "已复制" : "复制失败";
        setTimeout(() => { button.textContent = "复制"; }, 1500);
        return;
      }
      if (button.dataset.act === "retarget" || button.dataset.act === "cancel-queued" || button.dataset.act === "retry-queued" || button.dataset.act === "check-queued") {
        button.disabled = true;
        const action = button.dataset.act === "retarget" ? "retarget"
          : button.dataset.act === "cancel-queued" ? "cancel"
            : button.dataset.act === "retry-queued" ? "retry"
              : "check";
        await submitAction(button, "/api/messages/" + encodeURIComponent(button.dataset.bubble || "") + "/" + action);
        return;
      }
      const card = button.closest("[data-card]");
      if (button.dataset.act === "schedule-compose") {
        const scheduleRef = (button.dataset.scheduleRef || "").trim();
        if (!scheduleRef) return;
        const title = (button.dataset.scheduleTitle || "定时任务").trim();
        scheduleDraftRef = scheduleRef;
        scheduleScope.textContent = "关于「" + title + "」 ×";
        scheduleScope.hidden = false;
        draft.placeholder = button.dataset.scheduleMode === "edit" ? "修改这个定时任务…" : "追问这个定时任务…";
        draft.focus();
        return;
      }
      if (button.dataset.act === "schedule-try" || button.dataset.act === "schedule-enabled" || button.dataset.act === "schedule-history" || button.dataset.act === "schedule-list") {
        button.disabled = true;
        const scheduleRef = (button.dataset.scheduleRef || "").trim();
        const schedulePath = button.dataset.act === "schedule-list"
          ? "/api/schedules"
          : "/api/schedules/" + encodeURIComponent(scheduleRef) + "/"
            + (button.dataset.act === "schedule-try" ? "try" : button.dataset.act === "schedule-history" ? "history" : "enabled");
        const body = button.dataset.act === "schedule-enabled"
          ? JSON.stringify({ enabled: button.dataset.enabled === "1" })
          : "{}";
        await submitAction(button, schedulePath, body);
        return;
      }
      if (button.dataset.act === "suggest") {
        const text = (button.dataset.text || "").trim();
        if (!text || !ready || view.kind !== "chat") return;
        button.disabled = true;
        outgoing.push({
          clientId: crypto.randomUUID(),
          text,
          conversationId: view.id,
          executorId: lastState.executor_id,
          failed: false,
          inflight: false,
          acked: false,
          saved: false,
        });
        view.fresh = false;
        renderOutgoing();
        void deliverQueue();
        if (card) {
          await fetch("/api/cards/" + card.dataset.card + "/dismiss", { method: "POST" });
        }
        await refresh();
        return;
      }
      if (button.dataset.act === "thread") {
        const threadId = button.dataset.thread || (card && card.dataset.thread) || "";
        const bridge = window.regenic;
        if (threadId && !bridge?.openRecord) {
          if (sourceGroups(lastState.bubbles).some((group) => group.threadId === threadId)) openSource(threadId);
          else report("请在桌面应用内打开执行会话。");
          return;
        }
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
      if (button.dataset.act === "answer" && card.querySelector("[data-unnamed]")) {
        let note = card.querySelector(".note");
        if (!note) {
          note = document.createElement("div");
          note.className = "note";
          card.insertBefore(note, card.firstChild);
        }
        note.textContent = "有一道题没有可提交的身份，不能提交其余回答";
        return;
      }
      if (button.dataset.act === "answer") {
        const problems = validateAnswers([...card.querySelectorAll("[data-question]")].map((item) => ({
          id: item.dataset.question,
          options: [...item.querySelectorAll("input[type=radio], input[type=checkbox]")].map((input) => input.value),
          multi: Boolean(item.querySelector("input[type=checkbox]")),
          custom: Boolean(item.querySelector("input[data-custom]")),
          skip: item.dataset.skip === "1",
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
      await submitAction(button, path, JSON.stringify({ answers }));
    };
    function syncPending() {
      for (const card of chat.querySelectorAll("[data-card]")) {
        if (!pendingCards.has(card.dataset.card)) continue;
        card.setAttribute("aria-busy", "true");
        for (const control of card.querySelectorAll("button:not([data-act=thread]), input")) control.disabled = true;
      }
    }
    async function submitAction(button, path, body) {
      const card = button.closest("[data-card]");
      const key = card ? card.dataset.card : path;
      if (pendingCards.has(key)) return;
      pendingCards.add(key);
      button.disabled = true;
      syncPending();
      const id = view.id;
      report("正在提交…");
      try {
        await post(path, body);
        if (id === view.id) report("");
      } catch (error) {
        if (id === view.id) report("提交未确认，请核对状态。" + error.message);
      } finally {
        pendingCards.delete(key);
        button.disabled = false;
        chat.removeAttribute("data-markup");
        await update();
        paint();
      }
    }
    async function refresh() {
      const request = ++revision;
      const response = await fetch("/api/state", { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error("读取状态失败");
      const state = await response.json();
      if (request < appliedRevision) return;
      appliedRevision = request;
      awaitingState = false;
      lastState = state;
      if (view.id === null) view.id = state.active_conversation || "";
      paint();
    }
    function viewKey() {
      return view.kind === "source" ? "source:" + view.thread : "chat:" + view.id;
    }
    function paint() {
      const state = lastState;
      if (!state) return;
      const key = viewKey();
      const switched = key !== paintedView;
      const nearBottom = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 100;
      const interactive = state.executors.filter((item) => item.interactive);
      missingExecutor.hidden = !memory.hidden || interactive.length > 0 || view.kind !== "chat";
      const current = interactive.find((item) => item.id === state.executor_id);
      chatOnlyExecutor.hidden = !memory.hidden || view.kind !== "chat" || !current || current.client_tools === true;
      executor.hidden = interactive.length === 0;
      const options = interactive.map((item) =>
        '<option value="' + escapeAttr(item.id) + '">' + escapeText(item.label) + "</option>"
      ).join("");
      if (executor.getAttribute("data-markup") !== options) {
        executor.innerHTML = options;
        executor.setAttribute("data-markup", options);
      }
      const mismatch = state.active_conversation && view.id !== state.active_conversation;
      if (!switchingAgent) executor.value = current ? current.id : "";
      executor.disabled = Boolean(switchingAgent || awaitingState || activating || mismatch);
      known = state.bubbles;
      ready = !executor.disabled;
      sendButton.disabled = !ready;
      sendWait.hidden = ready;
      if (!ready) sendWait.textContent = switchingAgent ? "正在切换 Agent…" : activating ? "正在打开会话…" : "请重新选择对话";
      const sources = sourceGroups(state.bubbles);
      if (view.kind === "source" && !sources.some((group) => group.threadId === view.thread)) {
        view = { kind: "chat", id: view.id, fresh: view.fresh, thread: "" };
      }
      renderSidebar(state, sources);
      composerWrap.hidden = !memory.hidden || view.kind !== "chat";
      chat.hidden = !memory.hidden;
      viewOpen.hidden = !memory.hidden || view.kind !== "source" || !view.thread;
      if (!memory.hidden) {
        viewTitle.textContent = "记忆";
        viewTitle.classList.remove("is-editable");
      } else if (!viewTitle.isContentEditable) {
        const listed = (state.conversations || []).find((item) => item.id === view.id);
        const group = sources.find((item) => item.threadId === view.thread);
        viewTitle.textContent = view.kind === "source" ? (group ? group.title : "执行记录") : (listed ? listed.title : "新对话");
        viewTitle.classList.toggle("is-editable", view.kind === "chat" && Boolean(listed));
      }
      const html = view.kind === "source"
        ? renderSourceView(sources.find((item) => item.threadId === view.thread))
        : renderChat(state);
      retainCardChoices(chat, html);
      syncPending();
      outgoing = outgoing.filter((item) => !state.bubbles.some((bubble) => bubble.client_id === item.clientId));
      renderOutgoing();
      paintedView = key;
      if (switched) landOnLatest();
      else if (nearBottom) conversation.scrollTop = conversation.scrollHeight;
      if (!memory.hidden && !memoryDirty) fillMemory(state);
      syncJump();
    }
    function inConversation(state, bubble) {
      return (bubble.conversation_id || state.active_conversation || "") === view.id;
    }
    function isLoose(bubble) {
      return Boolean(bubble.projection && bubble.projection.association === "unbound");
    }
    function renderSidebar(state, sources) {
      const items = (state.conversations || []).slice();
      if (view.kind === "chat" && view.id && !items.some((item) => item.id === view.id)) {
        items.unshift({ id: view.id, title: "新对话", fresh: true });
      }
      const threads = items.map((item) => {
        const current = view.kind === "chat" && item.id === view.id;
        return '<div class="side-item' + (current ? " is-current" : "") + '">'
          + '<button data-nav="chat" data-id="' + escapeAttr(item.id) + '" type="button"' + (current ? ' aria-current="page"' : "") + ">"
          + '<span class="item-title">' + escapeText(item.title) + "</span>"
          + (item.running ? '<span class="live-dot" aria-label="进行中"></span>' : "")
          + "</button>"
          + (item.fresh ? "" : '<button class="item-action" data-nav="archive" data-id="' + escapeAttr(item.id) + '" type="button" aria-label="归档" title="归档"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>')
          + "</div>";
      }).join("");
      if (threadList.getAttribute("data-markup") !== threads) {
        threadList.innerHTML = threads;
        threadList.setAttribute("data-markup", threads);
      }
      const records = sources.map((group) => {
        const current = view.kind === "source" && group.threadId === view.thread;
        return '<div class="side-item' + (current ? " is-current" : "") + '">'
          + '<button data-nav="source" data-thread="' + escapeAttr(group.threadId) + '" type="button">'
          + '<span class="item-title">' + escapeText(group.title) + "</span>"
          + (group.at ? '<span class="item-time">' + escapeText(shortDate(group.at)) + "</span>" : "")
          + "</button></div>";
      }).join("");
      sourcesSection.hidden = sources.length === 0;
      if (sourceList.getAttribute("data-markup") !== records) {
        sourceList.innerHTML = records;
        sourceList.setAttribute("data-markup", records);
      }
    }
    /** Executor sessions that ran on their own. They are read here, never continued here. */
    function sourceGroups(bubbles) {
      const owned = new Set((lastState.sessions || []).filter((session) => session.run_id && session.thread_id).map((session) => session.thread_id));
      const groups = [];
      for (const bubble of bubbles) {
        if (!isLoose(bubble)) continue;
        const threadId = bubble.projection && bubble.projection.source_thread_id ? bubble.projection.source_thread_id : "";
        if (threadId && owned.has(threadId)) continue;
        let group = groups.find((item) => item.threadId === threadId);
        if (!group) {
          group = { threadId: threadId, bubbles: [], title: "", prompt: "", reply: "", at: 0 };
          groups.push(group);
        }
        group.bubbles.push(bubble);
        const at = Date.parse(String(bubble.projection.occurred_at || ""));
        if (Number.isFinite(at) && at > group.at) group.at = at;
        const projection = bubble.projection;
        const scheduled = projection.scheduled;
        if (scheduled && scheduled.title) group.title = String(scheduled.title);
        if (projection.entry_kind !== "message") continue;
        const said = projection.reply || bubble.body;
        const line = String(said || "").split("\\n").map((item) => item.trim()).find((item) => item) || "";
        if (!line) continue;
        if (projection.speaker === "user" && !group.prompt) group.prompt = line;
        if (projection.speaker === "assistant") group.reply = line.replace(/^【([^】]+)】$/, "$1").replace(/\\*\\*/g, "");
      }
      for (const group of groups) {
        const named = group.title || group.prompt || group.reply || "执行器会话";
        group.title = named.length > 28 ? named.slice(0, 28) + "…" : named;
      }
      return groups.sort((left, right) => right.at - left.at);
    }
    function shortDate(time) {
      const date = new Date(time);
      const now = new Date();
      const pad = (n) => (n < 10 ? "0" : "") + n;
      return date.toDateString() === now.toDateString()
        ? pad(date.getHours()) + ":" + pad(date.getMinutes())
        : (date.getMonth() + 1) + "/" + date.getDate();
    }
    function renderSourceView(group) {
      if (!group) return '<div class="empty-note">没有执行记录</div>';
      return renderSourceSession(group.bubbles, group.threadId, escapeText, escapeAttr, rich);
    }
    function renderChat(state) {
      const bubbles = state.bubbles.filter((bubble) => inConversation(state, bubble) && !isLoose(bubble));
      const starter = state.cards.find((card) => card.type === "starter");
      const visible = bubbles.filter((bubble) => !(starter && bubble.id === starter.bubble_id));
      const tasks = state.tasks.filter((task) => {
        const origin = task.origin_bubble_id ? state.bubbles.find((bubble) => bubble.id === task.origin_bubble_id) : null;
        return origin ? inConversation(state, origin) : view.id === (state.active_conversation || "");
      });
      const pending = outgoing.some((item) => item.conversationId === view.id && !state.bubbles.some((bubble) => bubble.client_id === item.clientId));
      if (!visible.length && !tasks.length && !pending) {
        const suggestions = starter && starter.status === "open" && starter.payload && starter.payload.suggestions ? starter.payload.suggestions : [];
        return '<div class="empty"><h1>有什么可以帮你？</h1>'
          + (suggestions.length
            ? '<div class="suggestions" data-card="' + escapeAttr(starter.id) + '">' + suggestions.map((text) =>
              '<button data-act="suggest" data-text="' + escapeAttr(text) + '" type="button">' + escapeText(text) + "</button>").join("") + "</div>"
            : "")
          + "</div>";
      }
      return tasks.map((task) => {
        const stop = task.status === "running"
          ? ' <button class="quiet" data-act="stop" data-task="' + escapeAttr(task.id) + '" type="button">停止</button>'
          : "";
        return '<div class="task">' + escapeText(task.title) + " · " + escapeText(task.status_line || task.status) + stop + "</div>";
      }).join("") + renderConversation(visible, state.cards, state.activities || [], state.sessions || []);
    }
    function renderConversation(bubbles, cards, activities, sessions) {
      const byBubble = new Map();
      for (const session of sessions) {
        if (!byBubble.has(session.bubble_id)) byBubble.set(session.bubble_id, []);
        byBubble.get(session.bubble_id).push(session);
      }
      let html = "";
      for (let index = 0; index < bubbles.length; ) {
        const bubble = bubbles[index];
        if (isBoundProgress(bubble) || isShownAnswer(bubble)) {
          const facts = [];
          const answers = [];
          while (index < bubbles.length && (isBoundProgress(bubbles[index]) || isShownAnswer(bubbles[index]))) {
            if (isShownAnswer(bubbles[index])) answers.push(bubbles[index]);
            else facts.push(bubbles[index]);
            index += 1;
          }
          if (facts.length) html += renderSourceTrail(facts, false, "");
          for (const answer of answers) html += renderBubble(answer, cards, activities);
          continue;
        }
        html += renderBubble(bubble, cards, activities);
        if (bubble.role === "user") {
          const runs = byBubble.get(bubble.id) || [];
          for (const run of runs) {
            const agent = lastState.executors.find((entry) => entry.id === run.executor_id);
            const status = { completed: "已结束", cancelled: "已停止", failed: "未完成" }[run.status];
            const link = run.thread_id && !(bubbles[index + 1] && isBoundProgress(bubbles[index + 1]))
              ? '<button type="button" class="quiet" data-act="thread" data-thread="' + escapeAttr(run.thread_id) + '">查看执行会话</button>' : "";
            const retry = run.status === "failed"
              ? '<button type="button" class="quiet" data-act="restore-draft" data-bubble="' + escapeAttr(bubble.id) + '">填回草稿</button>' : "";
            html += '<div class="activity run-origin">' + escapeText([agent?.label || run.executor_id, status].filter(Boolean).join(" · ")) + link + retry + "</div>";
          }
          if (!runs.length && bubble.turn_state === "pending" && !bubble.start_request && !bubble.note) {
            html += '<div class="activity" role="status">排队中</div>';
          }
        }
        index += 1;
      }
      return html;
    }
    function isBoundProgress(bubble) {
      return bubble.projection && bubble.projection.association === "bound"
        && (bubble.kind === "activity" || bubble.projection.display === "record");
    }
    function isShownAnswer(bubble) {
      return bubble.kind === "text" && bubble.projection
        && bubble.projection.entry_kind === "message"
        && bubble.projection.delivery === "shown";
    }
    function turnLive(group) {
      const thread = group[0] && group[0].projection ? group[0].projection.source_thread_id : "";
      const session = (lastState.sessions || []).find((item) => item.run_id && item.thread_id === thread);
      if (!session) return false;
      const activity = (lastState.activities || []).find((item) => item.bubble_id === session.bubble_id);
      return Boolean(activity && activity.state !== "ended" && activity.state !== "failed");
    }
    function nativeOf(item) {
      const text = item.body && item.body.indexOf("来源会话 · ") === 0 ? item.body.slice("来源会话 · ".length) : (item.body || "");
      return (item.projection && item.projection.native_type) || String(text).split(" · ")[0] || "";
    }
    function quietStep(item) {
      if (!item || item.kind !== "activity") return false;
      if (item.projection && item.projection.entry_kind === "status") return true;
      return stepKind(nativeOf(item)) === "quiet";
    }
    function stepLabel(item) {
      const text = item.body && item.body.indexOf("来源会话 · ") === 0 ? item.body.slice("来源会话 · ".length) : (item.body || "");
      if (stepKind(nativeOf(item)) !== "thought" || text.length <= 72) return text;
      return text.slice(0, 72) + "…";
    }
    function progressSummary(group) {
      const count = group.filter((item) => item.kind === "activity" && !quietStep(item) && stepKind(nativeOf(item)) === "step").length;
      const state = turnLive(group) ? "正在处理" : "已处理";
      return count ? state + " · " + count + " 步" : state;
    }
    function progressOpen(key, group) {
      if (seenProgress.has(key)) return "";
      seenProgress.add(key);
      return turnLive(group) ? " open" : "";
    }
    function renderSourceTrail(group, quoted, threadId) {
      const message = group.find((item) => item.kind === "source");
      const boundRecord = message && message.projection && message.projection.display === "record";
      const boundNotes = boundRecord
        ? group.filter((item) => item.kind === "source" && item.projection && item.projection.display === "record" && item.note)
        : [];
      const rawNote = !boundRecord && message && message.projection && message.projection.fold_note
        ? message.note
        : "";
      const caption = boundRecord
        ? ""
        : message
          ? (rawNote || !message.note || /未归属到某一轮/.test(message.note) ? "执行记录" : message.note)
          : (quoted ? "执行记录" : "");
      const answers = [];
      const facts = [];
      let hidden = 0;
      for (const item of group) {
        if (item.kind === "activity") {
          const text = item.body.indexOf("来源会话 · ") === 0 ? item.body.slice("来源会话 · ".length) : item.body;
          if (quietStep(item) || (quoted && stepKind(nativeOf(item)) === "thought")) {
            if (quoted && item.projection?.entry_kind !== "status") hidden += 1;
            continue;
          }
          const label = stepLabel(item);
          const detail = item.note || (label !== text ? text : "");
          facts.push(detail
            ? '<div class="activity-fact"><details data-progress="' + escapeAttr(item.id) + '"><summary>' + escapeText(label) + '</summary><pre>' + escapeText(detail) + '</pre></details></div>'
            : '<div class="activity-fact">' + escapeText(label) + '</div>');
        } else if (item.body) {
          answers.push('<div class="source-body">' + rich(item.body) + '</div>');
        }
      }
      if (hidden) facts.push('<div class="activity-fact is-hidden-count">另有 ' + hidden + ' 条底层记录</div>');
      const factLines = facts.join("");
      const progressKey = "activity:" + group[0].id;
      const progress = factLines
        ? '<details class="activity-progress" data-progress="' + escapeAttr(progressKey) + '"' + (quoted ? "" : progressOpen(progressKey, group)) + '><summary>' + escapeText(quoted ? "进度" : progressSummary(group)) + '</summary>' + factLines + '</details>'
        : "";
      const record = boundRecord
        ? boundNotes.map((item) => '<details class="raw-record" data-progress="' + escapeAttr(item.id) + '"><summary>原始记录</summary><pre>' + escapeText(item.note) + "</pre></details>").join("")
        : (rawNote
          ? '<details class="raw-record" data-progress="' + escapeAttr(message.id) + '"><summary>原始记录</summary><pre>' + escapeText(rawNote) + "</pre></details>"
          : "");
      const head = caption ? '<div class="source-label">' + escapeText(caption) + '</div>' : "";
      const open = threadId
        ? '<button class="quiet source-open" data-act="thread" data-thread="' + escapeAttr(threadId) + '" type="button">打开原会话</button>'
        : "";
      const section = quoted ? " source-section" : "";
      return '<div class="source-trail' + section + (message ? "" : " is-plain") + '" data-association="' + (quoted ? "unbound" : "bound") + '">' + head + answers.join("") + record + progress + open + '</div>';
    }
    function renderBubble(bubble, cards, activities) {
      const card = cards.find((item) => item.bubble_id === bubble.id);
      const body = bubble.body;
      if (bubble.kind === "handover") {
        return '<div class="divider" role="separator">' + escapeText(body.replace(/^从这里起由 (.+) 接手$/, "已切换到 $1")) + "</div>";
      }
      const shownAnswer = bubble.projection && bubble.projection.entry_kind === "message" && bubble.projection.delivery === "shown";
      const klass = bubble.role === "user" ? "user" : (shownAnswer ? "agent answer" : bubble.kind === "memory" ? "agent is-quiet" : "agent");
      const status = bubble.note || "";
      const raw = bubble.projection && bubble.projection.fold_note;
      const note = raw
        ? '<details class="raw-record" data-progress="' + escapeAttr(bubble.id) + '"><summary>原始记录</summary><pre>' + escapeText(status) + "</pre></details>"
        : (status ? '<span class="note">' + escapeText(status) + "</span>" : "");
      const client = bubble.client_id ? ' data-client="' + escapeAttr(bubble.client_id) + '"' : "";
      const text = bubble.role === "user" ? escapeText(body) : rich(withoutIds(body));
      if (!card) {
        const activity = activities.find((item) => item.bubble_id === bubble.id);
        const state = activity && activity.state === "waiting"
          ? "waiting"
          : activity && activity.state === "working"
            ? "working"
            : activity && activity.state === "unresolved"
              ? "unresolved"
              : activity && activity.state === "ended"
                ? "ended"
                : activity && activity.state === "failed"
                  ? "failed"
                  : "pending";
        const starting = bubble.turn_state === "pending" && bubble.start_request && !bubble.note;
        const showActivity = bubble.role === "user" && (bubble.turn_state === "running" || bubble.turn_state === "reconciling" || starting);
        const label = starting
          ? "正在启动"
          : state === "waiting"
            ? "等你回答"
            : state === "unresolved"
              ? "结果待确认"
              : state === "ended"
                ? "已结束"
                : state === "failed"
                  ? "未完成"
                  : state === "working"
                    ? "处理中"
                    : "等待响应";
        const meta = showActivity && !starting ? activityMeta(bubble, activity, state) : "";
        const hasRun = (lastState.sessions || []).some((item) => item.bubble_id === bubble.id && item.run_id);
        const stoppable = showActivity && !starting && hasRun && (state === "working" || state === "pending" || state === "waiting");
        const stop = !stoppable
          ? ""
          : activity && activity.stopping
            ? '<span class="activity-meta">正在停止</span>'
            : '<button class="quiet activity-stop" data-act="stop-turn" data-bubble="' + escapeAttr(bubble.id) + '" type="button">停止</button>';
        const indicator = showActivity
          ? '<div class="bubble agent"><div class="activity ' + state + '" role="status"><span class="activity-dot" aria-hidden="true"></span>' + label
            + (meta ? '<span class="activity-meta">' + escapeText(meta) + "</span>" : "") + stop + '</div></div>'
          : "";
        const actions = Array.isArray(bubble.allowed_actions) ? bubble.allowed_actions : [];
        const waitActions = actions.indexOf("retarget") >= 0
          ? '<div class="card-actions"><button class="quiet" data-act="wait-queued" data-bubble="' + escapeAttr(bubble.id) + '" type="button">继续等待</button> <button data-act="retarget" data-bubble="' + escapeAttr(bubble.id) + '" type="button">改到当前执行器</button> <button class="quiet" data-act="cancel-queued" data-bubble="' + escapeAttr(bubble.id) + '" type="button">取消</button></div>'
          : actions.indexOf("cancel") >= 0
            ? '<div class="card-actions"><button class="quiet" data-act="cancel-queued" data-bubble="' + escapeAttr(bubble.id) + '" type="button">取消</button></div>'
            : actions.indexOf("check") >= 0
              ? '<div class="card-actions"><button class="quiet" data-act="check-queued" data-bubble="' + escapeAttr(bubble.id) + '" type="button">查看状态</button></div>'
              : actions.indexOf("retry") >= 0
                ? '<div class="card-actions"><button data-act="retry-queued" data-bubble="' + escapeAttr(bubble.id) + '" type="button">重试</button></div>'
                : "";
        return '<div class="bubble ' + klass + '"' + client + ">" + text + note + waitActions + "</div>" + indicator;
      }
      const thread = card.payload && card.payload.thread_id
        ? ' data-thread="' + escapeAttr(card.payload.thread_id) + '"'
        : "";
      const open = card.status === "open" || card.status === "failed";
      const source = card.type === "unresolved" && open
        ? " unresolved"
        : card.type === "session" || (!open && card.type !== "schedule") ? " settled" : "";
      const kicker = open ? cardKicker(card) : "";
      const lead = card.type === "schedule" || (open && card.type === "question" && repeatsPrompt(card, body))
        ? ""
        : "<div>" + rich(withoutIds(body)) + "</div>";
      return '<div class="bubble card' + source + '" data-card="' + escapeAttr(card.id) + '"' + thread + ">"
        + (kicker ? '<div class="card-kicker">' + kicker + "</div>" : "")
        + lead + renderCard(card) + "</div>";
    }
    function repeatsPrompt(card, body) {
      const text = String(body || "").trim();
      const items = (card.payload && card.payload.items) || [];
      const prompts = items.length ? items.map((item) => item.prompt || "") : [card.payload && (card.payload.question || card.payload.prompt) || ""];
      return !text || prompts.some((prompt) => prompt && prompt.trim() === text);
    }
    function cardKicker(card) {
      if (card.type === "question") return "需要你回答";
      if (card.type === "send") return "确认后发送";
      if (card.type === "unresolved") return "需要你决定";
      return "";
    }
    /** Run and session ids stay in the record. The open action carries them. */
    function withoutIds(text) {
      return String(text || "")
        .replace(/原会话是 [^\\s。]+。/g, "")
        .replace(/运行 run-[\\w-]+ ?/g, "")
        .replace(/ ?\\(run run-[\\w-]+\\)/g, "");
    }
    function minutesSince(value, now) {
      const time = Date.parse(String(value || "").split("#")[0]);
      return Number.isFinite(time) ? Math.max(0, Math.floor((now - time) / 60000)) : null;
    }
    function activityMeta(bubble, activity, state) {
      const now = Date.now();
      const parts = [];
      const elapsed = minutesSince(bubble.created_at, now);
      if (elapsed !== null && elapsed >= 1) parts.push(elapsed + " 分钟");
      const updated = activity && activity.updated_at ? minutesSince(activity.updated_at, now) : null;
      if (updated !== null && (state === "working" || state === "pending")) {
        parts.push(updated < 1 ? "刚有更新" : "最近更新 " + updated + " 分钟前");
      }
      return parts.join(" · ");
    }
    function renderCard(card) {
      if (card.type === "schedule") {
        return renderScheduleCard(card, escapeText, escapeAttr);
      }
      if (card.type === "starter") return "";
      if (card.type === "continue") {
        if (card.status !== "open") return '<div class="card-meta">' + escapeText(statusLabel(card)) + "</div>";
        const thread = card.payload && card.payload.thread_id
          ? '<button class="quiet" data-act="thread" type="button">打开原会话</button>'
          : "";
        const notice = card.payload && card.payload.notice
          ? '<div class="note">' + escapeText(card.payload.notice) + "</div>"
          : "";
        return '<div class="card-actions"><button data-act="continue" type="button">继续这一轮</button>' + thread + "</div>" + notice;
      }
      if (card.type === "unresolved") {
        const open = card.status === "open";
        const waiting = open && card.payload && Boolean(card.payload.requested);
        const disabled = waiting ? " disabled" : "";
        const openThread = card.payload && card.payload.thread_id
          ? '<button class="quiet" data-act="thread" type="button">打开原会话</button>'
          : "";
        const choice = open
          ? '<button class="outline" data-act="release" type="button"' + disabled + '>先继续</button>'
            + '<button class="quiet" data-act="leave" type="button"' + disabled + '>结束这一轮</button>'
          : "";
        const notice = open && card.payload && card.payload.notice
          ? '<div class="note">' + escapeText(card.payload.notice) + "</div>"
          : "";
        const hint = open
          ? '<details class="card-hint"><summary>说明</summary>先继续：不再等这一轮，接着处理你的下一条。结束这一轮：停止并退出。都不会重新执行。</details>'
          : "";
        if (!open) return '<div class="card-meta">' + escapeText(statusLabel(card)) + "</div>" + (openThread ? '<div class="card-actions">' + openThread + "</div>" : "");
        return openThread || choice ? '<div class="card-actions">' + choice + openThread + "</div>" + notice + hint : "";
      }
      if (card.type === "session") {
        const openThread = card.payload && card.payload.thread_id
          ? '<div class="card-actions"><button class="quiet" data-act="thread" type="button">打开原会话</button></div>'
          : "";
        return openThread;
      }
      let notice = card.payload && card.payload.notice
        ? '<div class="note">' + escapeText(card.payload.notice) + "</div>"
        : "";
      if (card.status !== "open" && card.status !== "failed") {
        const openThread = card.type === "send" && card.status === "checking" && card.payload && card.payload.review
          ? ' <button class="quiet" data-act="thread" type="button">查看原会话</button>'
          : "";
        return '<div class="card-meta">' + escapeText(statusLabel(card)) + "</div>" + notice + openThread;
      }
      if (card.type === "send") {
        return notice + '<blockquote class="send-draft">' + escapeText(card.payload.text || "") + '</blockquote><div class="card-actions"><button data-act="confirm" type="button">发送</button><button class="quiet" data-act="cancel" type="button">不发</button></div>';
      }
      if (card.type !== "question") return '<div class="card-meta">' + escapeText(statusLabel(card)) + "</div>";
      return renderQuestion(card, notice);
    }
    function renderQuestion(card, notice) {
      const source = card.payload && card.payload.source;
      if (source !== "run" && source !== "schedule") {
        return notice + '<div class="note">这道题不能在这里回答。</div>';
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
      const openThread = card.payload && card.payload.thread_id
        ? '<button class="quiet" data-act="thread" type="button">打开原会话</button>'
        : "";
      const payload = card.payload || {};
      const heading = payload.presentation === "approval" ? "需要你批准"
        : payload.presentation === "plan_review" ? "需要你审阅计划"
        : "";
      const title = payload.title && !items.some((item) => item.prompt === payload.title)
        ? payload.title
        : "";
      const cardDetail = payload.detail && !items.some((item) => item.detail === payload.detail)
        ? payload.detail
        : "";
      const head = (heading ? '<div class="card-meta">' + heading + "</div>" : "")
        + (title ? "<div><strong>" + escapeText(title) + "</strong></div>" : "")
        + (cardDetail ? '<div class="note" style="white-space:pre-wrap">' + escapeText(cardDetail) + "</div>" : "");
      const rendered = items.map((item) => {
        const detail = item.detail
          ? '<div class="note" style="white-space:pre-wrap">' + escapeText(item.detail) + "</div>"
          : "";
        const blocked = !item.id || item.read_only === true;
        if (blocked) {
          return '<div data-unnamed="1"><div>' + escapeText(item.prompt || "")
            + "</div>" + detail + '<div class="note">这道题没有可提交的身份，不能在这里回答。</div></div>';
        }
        const options = item.options || [];
        const multi = item.multi === true;
        const custom = item.custom === true || options.length === 0;
        const labels = item.option_labels || {};
        const notes = item.option_notes || {};
        const choices = options.map((option) =>
          '<label><input type="' + (multi ? "checkbox" : "radio") + '" name="'
          + escapeAttr(card.id + ":" + item.id) + '" value="' + escapeAttr(option) + '"> '
          + escapeText(labels[option] || option)
          + (item.emphasized === option ? "（建议）" : "")
          + "</label>"
          + (notes[option] ? '<div class="note">' + escapeText(notes[option]) + "</div>" : "")
        ).join("");
        const field = custom
          ? '<input data-custom type="text" value="" placeholder="' + (options.length ? "其他" : "填写回答") + '">'
          : "";
        const prompt = item.prompt
          ? "<div>" + escapeText(item.prompt) + "</div>"
          : "";
        const skip = item.skip === true ? '<div class="note">可以不答这道题</div>' : "";
        return '<div data-question="' + escapeAttr(item.id) + '"' + (item.skip === true ? ' data-skip="1"' : "") + ">"
          + prompt + detail + choices + field + skip + "</div>";
      }).join("");
      notice = head + notice;
      const answerable = items.some((item) => item.id && item.read_only !== true);
      const answer = answerable ? '<button data-act="answer" type="button">回答</button>' : "";
      return notice + rendered + (answer || openThread ? '<div class="card-actions">' + answer + openThread + "</div>" : "");
    }
    function statusLabel(card) {
      const labels = {
        question: {
          checking: "正在核对",
          submitting: "正在核对",
          continuing: "已收到，正在继续任务",
          done: "已回答",
          expired: "已结束",
          cancelled: "已取消",
          failed: "没有提交成功",
        },
        send: {
          done: "已发送",
          cancelled: "已取消",
          expired: "已结束",
          submitting: "正在发送",
          checking: card.payload && card.payload.review ? "结果还没确认" : "正在重试",
          failed: "没有发送成功",
        },
        continue: { done: "已继续", submitting: "正在继续" },
        unresolved: { done: "已处理", cancelled: "已结束" },
        session: { done: "已结束" },
        schedule: { done: "已保存" },
        starter: { done: "已关闭" },
      };
      const named = labels[card.type] || {};
      return named[card.status] || "处理中";
    }
    function escapeText(value) {
      return String(value ?? "").replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]));
    }
    function escapeAttr(value) { return escapeText(value).replace(/"/g, "&quot;"); }
    const jumpLatest = document.querySelector("#jump-latest");
    function syncJump() {
      jumpLatest.hidden = view.kind !== "chat" || conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 400;
    }
    conversation.addEventListener("scroll", syncJump, { passive: true });
    jumpLatest.onclick = () => conversation.scrollTo({ top: conversation.scrollHeight, behavior: "smooth" });
    function landOnLatest() {
      conversation.scrollTop = conversation.scrollHeight;
      if (view.kind !== "source") return;
      const runs = chat.querySelectorAll(".source-run[open]");
      const target = runs.length ? runs[runs.length - 1] : null;
      if (!target || target.offsetHeight <= conversation.clientHeight) return;
      conversation.scrollTop += target.getBoundingClientRect().top - conversation.getBoundingClientRect().top - 16;
    }
    async function update() {
      try {
        await refresh();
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
