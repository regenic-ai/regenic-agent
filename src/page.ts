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
  if (chat.getAttribute("data-markup") === html) return;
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

import {centerHtml,centerCss,centerScript} from "./work-center";
import { groupDialog, groupScript } from "./orchestration";

export function agentPageHtml(): string {
  return `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>助手</title>
  <style>
${AGENT_PAGE_CSS}
${centerCss}
    .group-warning,#goal-form [role=alert] {color:var(--warn)}
    #goal-dialog {background:var(--elevated);color:var(--ink);border:1px solid var(--line);border-radius:16px;padding:20px;width:min(460px,85vw);max-height:83vh;overflow:auto}
    #goal-dialog::backdrop {background:#10182055}
    #goal-form textarea {box-sizing:border-box;display:block;width:100%;font:inherit;color:var(--ink);background:var(--bg);padding:8px;border:1px solid var(--line);border-radius:8px;margin:6px 0 12px}
    #goal-form textarea:disabled {opacity:.6}
    #goal-form button {padding:8px 12px;background:var(--wash);color:var(--ink);border-radius:10px}
    #goal-form button[type=submit] {float:right;color:var(--bg);background:var(--ink)}
    #goal-form button:disabled {opacity:.45}
    #group-dialog,.group-card {padding:16px;border:1px solid #8885;border-radius:14px;color:var(--ink);background:var(--elevated);overflow-wrap:anywhere}
    #group-dialog {width:min(440px,90vw);max-height:85vh;overflow:auto;box-shadow:var(--shadow-pop)}
    #group-form button {padding:7px 12px;border-radius:9px;color:var(--ink);background:var(--wash)}
    #group-form button[type=submit] {color:var(--bg);background:var(--ink);float:right}
    #group-form button:disabled {opacity:.45}
    #group-form textarea,#group-form select {color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:9px}
    #group-form [role=alert] {color:var(--warn)}
    #group-steps>div {border-top:1px solid var(--line);padding:6px 0}
    #turn-mode {font:inherit;color:var(--ink);background:var(--wash);border:0;border-radius:8px;padding:4px;max-width:84px}
    .group-card .group-rows>div {margin:10px 0}
    .group-card progress {display:block;width:100%;height:6px;accent-color:var(--live);margin:10px 0}
    .group-card.plan {padding:18px;box-shadow:var(--shadow)}
    .group-card.plan>div {border-top:1px solid var(--line);padding-top:8px}
    .group-card.plan p {font-size:14px;margin:8px 0}
    .group-card.plan button {padding:7px 10px;margin:8px 4px 0 0}
    .group-card.plan [data-op="approve"] {background:var(--ink);color:var(--bg);border-radius:9px}
    .group-card summary {color:var(--live);cursor:pointer;font-size:13px}
    .group-card small {color:var(--muted)}
    #group-dialog::backdrop {background:#10182055}
    #shared-requirements {margin:14px 0}
    #shared-requirements summary {color:var(--live);cursor:pointer}
    #shared-requirements input:not([type=checkbox]) {box-sizing:border-box;width:100%;padding:8px;margin-top:5px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)}
    #group-form textarea,#group-form select {display:block;width:100%;box-sizing:border-box;font:inherit;margin:6px 0;padding:6px}
    #group-form label,.group-card>div {display:block;margin:10px 0}
    #group-form p,.group-card small {font-size:13px;opacity:.8}
    .group-card {margin:10px 0;white-space:pre-wrap}
    .group-card details {max-height:220px;overflow:auto}
    .group-card pre[data-diff] {max-height:220px;overflow:auto;white-space:pre-wrap;font-size:12px;margin:8px 0}
    .group-card .group-gate,.group-card .group-question {margin:10px 0;padding:12px 14px;border-radius:12px;background:var(--wash);white-space:normal}
  </style>
</head>
<body>
  <aside id="sidebar" aria-label="对话列表">
    <div class="side-top">
      <span class="side-brand">助手</span>
      <button class="icon-button" id="side-hide" type="button" aria-label="收起侧栏">${ICON_SIDE}</button>
    </div>
    <div class="side-scroll">
      <div class="side-list"><div class="side-item"><button data-nav="new" type="button">${ICON_NEW}<span class="item-title">新对话</span></button></div></div>
      <div class="side-list"><div class="side-item"><button id="wc-open" data-nav="work" type="button"><svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="M2 5h16v12H2zM7 5V2h6v3M2 10h16M9 10v2h2v-2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="item-title">工作中心</span><span id="wc-count"></span></button></div></div>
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
          <p class="memory-lead">记忆保存在本机。选入提示的内容会交给当前执行器，可能发送到远程模型。删除记忆不会删除已发送的对话。</p>
          <label class="memory-head"><span class="memory-name">对话记忆</span>
            <select id="memory-mode" aria-label="对话记忆"><option value="explicit">仅明确要求时记住</option><option value="auto">自动学习</option><option value="paused">暂停读写</option></select>
          </label>
          <p class="memory-hint" id="memory-explain">暂停不影响手写设定和今日记录。</p>
          <h2 class="memory-layer">你写的</h2>
          <div class="memory-field"><span class="memory-head"><span class="memory-name">助手设定</span><span class="memory-tools"><button class="memory-link" id="memory-role-reset" type="button">恢复默认</button><span class="memory-count" data-count="role"></span></span></span><span class="memory-hint">角色和说话方式，可以恢复默认</span><textarea data-memory="role" data-limit="${MEMORY_LIMITS.role}" rows="3" aria-label="助手设定"></textarea></div>
          <label class="memory-field"><span class="memory-head"><span class="memory-name">关于你</span><span class="memory-count" data-count="about"></span></span><span class="memory-hint">称呼、时区、工作背景</span><textarea data-memory="about" data-limit="${MEMORY_LIMITS.about}" rows="4" placeholder="例如：叫我阿年；时区 Asia/Shanghai" aria-label="关于你"></textarea></label>
          <label class="memory-field"><span class="memory-head"><span class="memory-name">规则</span><span class="memory-count" data-count="rules"></span></span><span class="memory-hint">一行一条，执行器一直遵守</span><textarea data-memory="rules" data-limit="${MEMORY_LIMITS.rules}" rows="6" placeholder="例如：先给结论；对外发消息前先给我确认" aria-label="规则"></textarea></label>
          <section class="memory-recent" id="learned"><h2 class="memory-layer">助手了解到的</h2><div id="learned-list"></div></section>
          <h2 class="memory-layer">每轮变化</h2>
          <label class="memory-field"><span class="memory-head"><span class="memory-name">今天</span><span class="memory-count" data-count="log"></span></span><span class="memory-hint">今天做过的事，明天换一页，放进 CONTEXT 的 today</span><textarea data-memory="log" data-limit="${MEMORY_LIMITS.log}" rows="4" placeholder="例如：- 汇总了本周发票" aria-label="今天"></textarea></label>
          <div class="memory-recent" id="memory-recent" hidden><span class="memory-name">助手最近记下</span><ul></ul></div>
          <details class="memory-preview"><summary>预览新会话的提示</summary><div id="memory-prompt"></div></details>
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
          <select id="turn-mode" aria-label="任务模式" title="选择本条消息的执行方式"><option value="auto">自动</option><option value="single">单任务</option></select>
          <button id="group-open" class="quiet" type="button">协作</button>
          <button id="schedule-scope" class="quiet" type="button" hidden></button>
          <span id="send-wait" class="note" role="status">正在连接…</span>
        </div>
        <button id="send" type="submit" disabled aria-label="发送"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3.4M3.8 7.4 8 3.2l4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      </div>
    </form></div>
  </div>
  ${groupDialog}
  ${centerHtml}
  <script>
    const retainCardChoices = ${retainCardChoices.toString()};
    const validateAnswers = ${validateAnswers.toString()};
    const renderScheduleCard = ${renderScheduleCard.toString()};
    const stepKind = ${stepKind.toString()};
    const renderSourceSession = ${renderSourceSession.toString()};
    const renderRich = ${renderRich.toString()};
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
    // Unsubmitted answers stay in this window and are scoped to a single view.
    function cardDrafts() {
      const values = new Map();
      for (const field of chat.querySelectorAll("[data-question] input")) {
        const key = fieldKey(field);
        if (field.hasAttribute("data-custom")) values.set(key, field.value);
        else if (field.checked) values.set(key, true);
      }
      return values;
    }
    function fieldKey(field) {
      return JSON.stringify([field.closest("[data-card]").dataset.card, field.closest("[data-question]").dataset.question,
        field.type, field.hasAttribute("data-custom") ? null : field.value]);
    }
    function restoreCards(values) {
      for (const field of chat.querySelectorAll("[data-question] input")) {
        const value = values.get(fieldKey(field));
        if (field.hasAttribute("data-custom")) field.value = value ?? "";
        else field.checked = value === true;
      }
    }
    const reading = new Map();
    let unread = false;
    function lastReply() {
      const replies = chat.querySelectorAll("[data-reply]");
      return replies[replies.length - 1]?.dataset.reply;
    }
    function readingAnchor() {
      const edge = conversation.getBoundingClientRect().top;
      for (const node of chat.querySelectorAll("[data-message],details[data-progress]")) {
        const box = node.getBoundingClientRect();
        if (box.height && box.bottom > edge) return { id: node.dataset.message || node.dataset.progress, offset: box.top - edge };
      }
    }
    function atLatest() {
      return conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 24;
    }
    function leaveView() {
      if (!paintedView) return;
      const key = paintedView;
      const atEnd = atLatest();
      const open = new Set([...chat.querySelectorAll("details[open][data-progress]")].map((node) => node.dataset.progress));
      reading.delete(key);
      reading.set(key, { open, cards: cardDrafts(), anchor: !atEnd && readingAnchor(), unread, reply: lastReply(), top: atEnd ? null : conversation.scrollTop, logs: logPositions() });
      if (reading.size > 40) reading.delete(reading.keys().next().value);
      paintedView = "";
    }
    function logPositions() {
      return new Map([...chat.querySelectorAll(".step-log")].map((node) =>
        [node.closest("details").dataset.progress, node.scrollTop]));
    }
    let appliedRevision = 0;
    /** Resolves once the server has switched to the conversation being opened. */
    let activating = null;
    let switchSeq = 0;
    const rich = (text) => renderRich(text, escapeText, escapeAttr);
    const sendButton = document.querySelector("#send");
    let ready = false;
    function syncSend() { sendButton.disabled = !ready || !draft.value.trim(); }
    function fitDraft() {
      syncSend();
      draft.style.height = "auto";
      const next = Math.min(draft.scrollHeight, 200);
      draft.style.height = next + "px";
      draft.style.overflowY = draft.scrollHeight > 200 ? "auto" : "hidden";
    }
    draft.focus();
    fitDraft();
    draft.addEventListener("input", () => {
      const follow = atLatest();
      fitDraft();
      if (follow) conversation.scrollTop = conversation.scrollHeight;
      syncJump();
    });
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
    const modeSelect = document.querySelector("#memory-mode");
    const learnedList = document.querySelector("#learned-list");
    let learnedVersion = "";
    let editingFact = false;
    let managing = false;
    async function manageFact(body) {
      if (managing) return;
      if (editingFact && !["edit", "delete"].includes(body.action)) {
        modeSelect.value = lastState.memory.mode || "explicit";
        memoryStatus("请先保存或取消正在编辑的记忆");
        return;
      }
      managing = true;
      modeSelect.disabled = true;
      try {
        const response = await fetch("/api/memory/manage", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error?.message || "保存失败");
        lastState = result;
        modeSelect.value = result.memory.mode;
        editingFact = false;
        learnedVersion = "";
        renderLearned(result);
        if (memoryDirty) void previewDraft();
        else renderPreview(result.memory.preview);
        memoryStatus("已更新，下次请求生效");
      } catch (error) {
        modeSelect.value = lastState.memory.mode || "explicit";
        memoryStatus(error.message || "记忆更新失败，请重试");
      } finally {
        managing = false;
        modeSelect.disabled = false;
      }
    }
    modeSelect.onchange = () => { void manageFact({ action: "mode", mode: modeSelect.value }); };
    function renderLearned(state) {
      const facts = state.memory.facts || [];
      const selected = (state.executors || []).find(e => e.id === state.executor_id);
      if (!managing) modeSelect.value = state.memory.mode || "explicit";
      document.querySelector("#memory-explain").textContent =
        "暂停不影响手写设定和今日记录。" + (selected && !selected.client_tools ? "当前执行器无法通过对话保存记忆。" : "");
      const version = JSON.stringify(facts);
      if (editingFact || version === learnedVersion) return;
      learnedVersion = version;
      learnedList.replaceChildren();
      if (!facts.length) {
        learnedList.textContent = "暂无记忆。可以在对话中说「记住我喜欢先看结论」。";
        return;
      }
      for (const [kind, label] of [["about", "关于你"], ["preference", "回答偏好"], ["rule", "明确规则"]]) {
        const group = facts.filter(f => f.kind === kind);
        if (!group.length) continue;
        const heading = document.createElement("h3");
        heading.textContent = label;
        learnedList.append(heading);
        for (const f of group) {
          const row = document.createElement("div");
          row.className = "learned-row";
          const line = document.createElement("span");
          line.textContent = (f.pinned ? "已固定 · " : "") + (f.scope === "*" ? "" : "仅原会话 · ")
            + (f.status === "candidate" ? "待确认，不参与回答 · " : "") + f.text;
          const actions = document.createElement("div");
          actions.className = "memory-tools";
          const apply = (action, text) => manageFact({ action, id: f.id, revision: f.revision, text });
          const button = (name, click) => {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "memory-link";
            b.textContent = name;
            b.onclick = click;
            actions.append(b);
          };
          const source = document.createElement("div");
          source.hidden = true;
          source.className = "memory-hint";
          source.textContent = f.source ? f.source.at.slice(0, 10) + " · " + f.source.text : "原消息已不可用";
          button("来源", () => { source.hidden = !source.hidden; });
          const cancel = () => {
            editingFact = false;
            learnedVersion = "";
            renderLearned(lastState);
          };
          button(f.status === "candidate" ? "确认或编辑" : "编辑", () => {
            if (editingFact) return;
            editingFact = true;
            const input = document.createElement("input");
            input.setAttribute("aria-label", "编辑记忆");
            input.maxLength = 240;
            input.value = f.text;
            line.replaceWith(input);
            actions.replaceChildren();
            button("保存记忆", () => apply("edit", input.value));
            button("取消", cancel);
            input.focus();
          });
          if (f.status === "active") button(f.pinned ? "取消固定" : "固定", () => apply("pin"));
          if (f.canUndo) button("撤销更新", () => apply("undo"));
          button("删除", () => {
            if (editingFact) return;
            editingFact = true;
            actions.replaceChildren();
            button("确认删除", () => apply("delete"));
            button("取消", cancel);
          });
          row.append(line, actions, source);
          learnedList.append(row);
        }
      }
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
      renderLearned(state);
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
      if (open) leaveView();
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
    memory.addEventListener("input", (event) => {
      if (!event.target.matches("[data-memory]")) return;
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
    ${centerScript}
    ${groupScript}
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
      // Measure before the incoming draft changes the height of the composer.
      if (view.kind !== "chat" || view.id !== id) leaveView();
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
        if((lastState.task_groups||[]).some(g=>g.conversation_id===id&&(!["stopped","delivered","partial"].includes(g.phase)||g.gate)))return report("请先处理或停止会话中的协作任务，再归档。");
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
    const sendWait = document.querySelector("#send-wait");
    let known = [];
    let outgoing = [];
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
        clientId: (document.querySelector("#turn-mode").value === "single" ? "single-turn-" : "") + crypto.randomUUID(),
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
    function deliverableMessages(conversationId) {
      const batch = [];
      for (const item of outgoing) {
        if (item.acked || item.conversationId !== conversationId) continue;
        if (item.failed) break;
        if (batch.length && item.executorId !== batch[0].executorId) break;
        batch.push(item);
      }
      return batch;
    }
    async function deliverQueue(conversationId = view.id) {
      if (activating) await activating.catch(() => {});
      const batch = deliverableMessages(conversationId);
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
        if (deliverableMessages(conversationId).length) void deliverQueue(conversationId);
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
          const earlierFailed = outgoing.slice(0, outgoing.indexOf(item)).some((earlier) => earlier.conversationId === item.conversationId && !earlier.acked && earlier.failed);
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
      if (button.dataset.act === "answer") {
        const gate = button.closest("[data-gate]");
        if (gate) {
          const selected = gate.querySelector("input:checked")?.value;
          if (!selected) return report("请选择一个");
          button.disabled = true;
          await submitAction(button, "/api/task-groups/" + gate.dataset.group + "/actions", JSON.stringify({
            action: "resolve_gate", gate_id: gate.dataset.gate, resolution: selected,
            expected_version: Number(gate.dataset.version), client_request_id: crypto.randomUUID(),
          }));
          return;
        }
        const worker = button.closest("[data-worker-question]");
        if (worker) {
          const selected = worker.querySelector("input:checked")?.value;
          const custom = worker.querySelector("input[data-custom]")?.value.trim();
          const text = custom || selected;
          if (!text) return report("请填写回答");
          button.disabled = true;
          await submitAction(button, "/api/task-groups/" + worker.dataset.group + "/actions", JSON.stringify({
            action: "answer", question_id: worker.dataset.workerQuestion, text,
            expected_version: Number(worker.dataset.version), client_request_id: crypto.randomUUID(),
          }));
          return;
        }
      }
      if (button.dataset.act === "workspace") {
        const card = button.closest(".group-card");
        const root = card?.querySelector("[name=workspace_root]")?.value.trim();
        if (!root) return report("请填写仓库的绝对路径");
        button.disabled = true;
        try {
          await post("/api/workspace", JSON.stringify({ root }));
          report("");
          await update();
        } catch (error) {
          report(error.message);
        } finally {
          button.disabled = false;
        }
        return;
      }
      if (button.dataset.act === "group") {
        const data = button.dataset;
        const group = lastState.task_groups.find(g => g.id === data.id);
        if (!group || group.version !== Number(data.version)) return update();
        if (data.op === "steer" || data.op === "reroute" || data.op === "follow_up") return openControl(group,group.steps.find(s=>s.key===data.key),data.op);
        if(data.op==="revise_goal")return openGoal(group);
        if(data.op==="source"){
          const card=button.closest(".group-card");
          const rows=card.querySelector(".group-rows");
          if(rows.hidden)card.querySelector("[data-fold]").click();
          const source=card.querySelector('details[data-progress="group-'+group.id+'-'+data.key+'"]');
          if(source){source.open=true;source.scrollIntoView({block:"center"});}
          return;
        }
        if(group.review && ["retry_summary","partial"].includes(data.op) && !confirm("部分结果没有原始证据。确认仅依据执行器陈述继续汇总？"))return;
        if(["exclude","stop_step"].includes(data.op)){
          const target=group.steps.find(s=>s.key===data.key);
          if(!target || !confirm("仅排除这一步？"+target.instruction.slice(0,120)+"。其他步骤继续。运行中会请求停止，不支持取消时等待远端结束。部分汇总需另行确认。"))return;
        }
        if (data.op === "diff" || data.op === "diff_more") {
          const card = button.closest(".group-card");
          const pre = card?.querySelector('[data-diff="'+data.id+'-'+data.key+'"]');
          const more = card?.querySelector('[data-op="diff_more"][data-key="'+data.key+'"]');
          const cursor = data.op === "diff_more" ? more?.dataset.cursor : "";
          const res = await fetch("/api/task-groups/"+data.id+"/steps/"+data.key+"/diff"+(cursor?"?cursor="+encodeURIComponent(cursor):""),{cache:"no-store"});
          const body = await res.json();
          if (!res.ok) return report(body.error?.message || "无法读取改动");
          if (pre) {
            pre.hidden = false;
            const page = (body.files||[]).map(file=>file.status+" "+file.path).join("\\n")+(body.diff?"\\n\\n"+body.diff:"") || "没有文件改动";
            pre.textContent = data.op === "diff_more" ? pre.textContent+"\\n"+body.diff : page;
          }
          if (more) {
            more.hidden = body.next_cursor == null;
            if (body.next_cursor != null) more.dataset.cursor = String(body.next_cursor);
          }
          return;
        }
        if (data.op === "edit") return openGroupForm(group);
        if (data.op === "approve") {
          const card = button.closest(".group-card");
          const autonomy = card?.querySelector("[name=autonomy]")?.value;
          await submitAction(button,"/api/task-groups/"+data.id+"/actions",JSON.stringify({
            action:"approve", expected_version:group.version, autonomy,
            max_starts:Number(card?.querySelector("[name=max_starts]")?.value),
            max_added:Number(card?.querySelector("[name=max_added]")?.value),
            allow_partial:!!card?.querySelector("[name=allow_partial]")?.checked,
            serialize:!!card?.querySelector("[name=serialize]")?.checked,
            deliver_to:card?.querySelector("[name=deliver_to]")?.value||"",
            open_delivery:!!card?.querySelector("[name=open_delivery]")?.checked,
            client_request_id:crypto.randomUUID()
          }));
          return;
        }
        if (data.op === "redeliver") {
          const card = button.closest(".group-card");
          await submitAction(button,"/api/task-groups/"+data.id+"/actions",JSON.stringify({
            action:"redeliver", expected_version:group.version,
            deliver_to:card?.querySelector("[name=redeliver_to]")?.value||"",
            client_request_id:crypto.randomUUID()
          }));
          return;
        }
        if (["approve_outbound","reject_outbound","edit_outbound","retry_outbound","abandon_outbound"].includes(data.op)) {
          const box = button.closest("[data-outbound-id]");
          const text = data.op === "edit_outbound" ? box?.querySelector("textarea")?.value : undefined;
          await submitAction(button,"/api/task-groups/"+data.id+"/actions",JSON.stringify({
            action:data.op, expected_version:group.version, message_id:data.key, ...(text!==undefined?{text}:{}),
            client_request_id:crypto.randomUUID()
          }));
          return;
        }
        if (data.op === "stop" && !confirm("停止以下未完成步骤？已完成的材料将保留，远端可能仍在运行。"+group.steps.filter(s=>!["ready","failed","stopped"].includes(s.state)).map(s=>s.instruction.slice(0,50)).join("、"))) return;
        const step = group.steps.find(s=>s.key === data.key);
        await submitAction(button,"/api/task-groups/"+data.id+"/actions",JSON.stringify({
          action:data.op, expected_version:group.version, step_key:data.key, expected_task_id:step?.task_id, expected_run_id:step?.run_id,
          client_request_id:crypto.randomUUID()
        }));
        return;
      }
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
      if (button.dataset.act === "copy-source" || button.dataset.act === "copy-message" || button.dataset.act === "copy-code" || button.dataset.act === "copy-table") {
        const reply = button.closest(".source-reply");
        const message = button.dataset.bubble ? known.find((entry) => entry.id === button.dataset.bubble) : null;
        const code = button.closest(".md-code-wrap")?.querySelector("code");
        const table = button.closest(".md-table-wrap")?.querySelector("table");
        const body = button.dataset.act === "copy-source"
          ? (reply ? reply.querySelector(".source-text").innerText : "")
          : button.dataset.act === "copy-message"
            ? String(message?.body || "")
            : button.dataset.act === "copy-code"
              ? String(code?.innerText || "")
              : table ? [...table.rows].map((row) => [...row.cells].map((cell) => cell.innerText).join("\\t")).join("\\n") : "";
        const text = body && reply?.dataset.heading && button.dataset.act === "copy-source" ? reply.dataset.heading + "\\n" + body : body;
        if (!text) return;
        let copied = false;
        try {
          await Promise.race([
            navigator.clipboard.writeText(text),
            new Promise((_, reject) => setTimeout(() => reject(new Error("copy timeout")), 400)),
          ]);
          copied = true;
        } catch {
          const field = document.createElement("textarea");
          field.value = text;
          field.setAttribute("readonly", "");
          field.style.position = "fixed";
          field.style.left = "0";
          field.style.top = "0";
          field.style.opacity = "0";
          document.body.appendChild(field);
          field.focus();
          field.select();
          field.setSelectionRange(0, text.length);
          copied = document.execCommand("copy");
          field.remove();
        }
        const idle = button.dataset.act === "copy-source" || button.dataset.act === "copy-code" || button.dataset.act === "copy-table" ? "复制" : "复制";
        button.textContent = copied ? "已复制" : "复制失败";
        setTimeout(() => { button.textContent = idle; }, 1500);
        return;
      }
      if (button.dataset.act === "edit-message") {
        const original = known.find((entry) => entry.id === button.dataset.bubble);
        if (!original || original.role !== "user" || !inConversation(lastState, original)) return;
        if (draft.value.trim()) return report("请先保存或发送当前草稿。");
        draft.value = original.body;
        fitDraft();
        draft.focus();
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
    function syncQuestion(card) {
      const submit = card.querySelector('[data-act="answer"]');
      if (!submit || pendingCards.has(card.dataset.card)) return;
      const questions = [...card.querySelectorAll("[data-question]")];
      const missing = questions.filter((item) => item.dataset.skip !== "1" &&
        !item.querySelector("input:checked") && !item.querySelector("input[data-custom]")?.value.trim());
      submit.disabled = missing.length > 0 || !!card.querySelector("[data-unnamed]");
      const hint = card.querySelector(".answer-hint");
      const hintText = !missing.length ? "" : questions.length > 1 ? "还有 " + missing.length + " 项待回答"
        : !missing[0].querySelector("[data-custom]") ? "请选择答案"
        : missing[0].querySelector("input[type=radio], input[type=checkbox]") ? "请选择或填写答案" : "请填写答案";
      if (hint && hint.textContent !== hintText) hint.textContent = hintText;
    }
    chat.addEventListener("input", (event) => {
      const card = event.target.closest("[data-card]");
      if (card) syncQuestion(card);
    });
    function syncPending() {
      for (const card of chat.querySelectorAll("[data-card]")) {
        if (!pendingCards.has(card.dataset.card)) {
          syncQuestion(card);
          continue;
        }
        const submit = card.querySelector('[data-act="answer"]');
        if (submit) submit.textContent = "提交中…";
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
      report(button.dataset.act === "answer" ? "" : "正在提交…");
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
      if (response.status === 503) {
        const result = await response.json().catch(() => ({}));
        const error = new Error(result.error?.message || "助手正在启动…");
        error.starting = true;
        throw error;
      }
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
      paintWork(state);
      const key = viewKey();
      const switched = key !== paintedView;
      const nearBottom = atLatest();
      if (switched) leaveView();
      const interactive = state.executors.filter((item) => item.interactive);
      missingExecutor.hidden = !memory.hidden || interactive.length > 0 || view.kind !== "chat";
      const selected = state.active_conversation && view.id !== state.active_conversation
        ? state.conversations?.find(item => item.id === view.id)?.executor_id : state.executor_id;
      const current = interactive.find((item) => item.id === (selected || state.executor_id));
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
      const mode = document.querySelector("#turn-mode");
      const canPlan = !state.group_policy || state.group_policy.planners.includes(current?.id);
      mode.options[0].disabled = !canPlan;
      mode.value = canPlan ? (mode.dataset.choice || "auto") : "single";
      mode.disabled = executor.disabled || !canPlan;
      mode.onchange = () => {mode.dataset.choice = mode.value;};
      mode.title = canPlan ? "自动允许提出协作计划，单任务只使用当前执行器" : "当前执行器未开放自动规划";
      document.querySelector("#group-open").hidden = state.group_policy?.mode === "off";
      known = state.bubbles;
      ready = !executor.disabled;
      syncSend();
      sendWait.hidden = ready;
      if (!ready) sendWait.textContent = switchingAgent ? "正在切换 Agent…" : activating ? "正在打开会话…" : "请重新选择对话";
      const sources = sourceGroups(state.bubbles);
      if (view.kind === "source" && !sources.some((group) => group.threadId === view.thread)) {
        view = { kind: "chat", id: view.id, fresh: view.fresh, thread: "" };
      }
      const continuations = pendingReplies(state);
      renderSidebar(state, sources, continuations);
      composerWrap.hidden = !memory.hidden || view.kind !== "chat";
      chat.hidden = !memory.hidden;
      viewOpen.hidden = !memory.hidden || view.kind !== "source" || !view.thread;
      if (!memory.hidden) {
        viewTitle.textContent = "记忆";
        viewTitle.classList.remove("is-editable");
        if (!memoryDirty) fillMemory(state);
        return;
      }
      if (!viewTitle.isContentEditable) {
        const listed = (state.conversations || []).find((item) => item.id === view.id);
        const group = sources.find((item) => item.threadId === view.thread);
        viewTitle.textContent = view.kind === "source" ? (group ? group.title : "执行记录") : (listed ? listed.title : "新对话");
        viewTitle.classList.toggle("is-editable", view.kind === "chat" && Boolean(listed));
      }
      const html = view.kind === "source"
        ? renderSourceView(sources.find((item) => item.threadId === view.thread))
        : renderChat(state, continuations.get(view.id));
      const changed = chat.getAttribute("data-markup") !== html;
      const saved = switched ? reading.get(key) : null;
      const offsets = switched ? saved?.logs : changed ? logPositions() : null;
      const anchor = switched ? saved?.anchor : changed && !nearBottom && readingAnchor();
      const previous = switched ? saved?.reply : lastReply();
      const workspaceDrafts = [...chat.querySelectorAll('input[name="workspace_root"]')].map((input) => ({
        id: input.closest(".group-card")?.getAttribute("data-group-id") || "",
        value: input.value,
        focused: document.activeElement === input,
      }));
      const openDiffs = [...chat.querySelectorAll("pre[data-diff]")].flatMap((pre) => {
        if (pre.hidden) return [];
        const more = pre.nextElementSibling;
        return [{
          key: pre.getAttribute("data-diff") || "",
          text: pre.textContent || "",
          cursor: more && "dataset" in more ? more.dataset.cursor || "" : "",
          moreHidden: !more || more.hidden,
        }];
      });
      retainCardChoices(chat, html);
      for (const draft of workspaceDrafts) {
        const field = draft.id ? chat.querySelector('.group-card[data-group-id="' + draft.id + '"] input[name="workspace_root"]') : null;
        if (!field) continue;
        field.value = draft.value;
        if (draft.focused) field.focus();
      }
      for (const item of openDiffs) {
        const pre = item.key ? chat.querySelector('pre[data-diff="' + item.key + '"]') : null;
        if (!pre) continue;
        pre.hidden = false;
        pre.textContent = item.text;
        const more = pre.nextElementSibling;
        if (more && more.getAttribute("data-op") === "diff_more") {
          more.hidden = item.moreHidden;
          if (item.cursor) more.dataset.cursor = item.cursor;
        }
      }
      if (changed) {
        // Keep duration visible when there is no log, otherwise use a single disclosure.
        for (const trail of chat.querySelectorAll(":scope > .turn-time + .source-trail.is-plain")) {
          const summary = trail.querySelector(":scope > .activity-progress > summary");
          if (!summary) continue;
          const duration = trail.previousElementSibling;
          duration.classList.add("step-preview");
          summary.append(duration);
        }
      }
      if (switched) {
        restoreCards(saved?.cards ?? new Map());
        reading.delete(key);
      }
      if (saved) {
        for (const node of chat.querySelectorAll("details[data-progress]")) node.open = saved.open.has(node.dataset.progress);
      }
      if (offsets?.size) {
        for (const node of chat.querySelectorAll(".step-log")) node.scrollTop = offsets.get(node.closest("details").dataset.progress) || 0;
      }
      syncPending();
      outgoing = outgoing.filter((item) => !state.bubbles.some((bubble) => bubble.client_id === item.clientId));
      renderOutgoing();
      updateTimers();
      paintedView = key;
      if (switched) unread = Boolean(saved?.unread);
      const latest = lastReply();
      if ((switched ? saved?.top != null : !nearBottom) && latest && latest !== previous) unread = true;
      const target = anchor && [...chat.querySelectorAll("[data-message],details[data-progress]")]
        .find(node => (node.dataset.message || node.dataset.progress) === anchor.id);
      if (target) conversation.scrollTop += target.getBoundingClientRect().top - conversation.getBoundingClientRect().top - anchor.offset;
      else if (saved?.top != null) conversation.scrollTop = saved.top;
      else if (switched) landOnLatest();
      else if (nearBottom && changed) conversation.scrollTop = conversation.scrollHeight;
      syncJump();
    }
    function inConversation(state, bubble) {
      return (bubble.conversation_id || state.active_conversation || "") === view.id;
    }
    function isLoose(bubble) {
      return Boolean(bubble.projection && bubble.projection.association === "unbound");
    }
    // A question can finish the original run. The executor then starts a
    // separate turn on the same thread, before its answer reaches this view.
    function pendingReplies(state) {
      const last = new Map();
      const turns = new Map();
      const pending = new Map();
      for (const bubble of state.bubbles) {
        if (isLoose(bubble)) continue;
        const id = bubble.conversation_id || state.active_conversation || "";
        if (bubble.kind !== "activity") last.set(id, bubble);
        const fact = bubble.projection;
        if (fact?.entry_kind !== "status" || !fact.turn_state) continue;
        const prior = turns.get(fact.source_thread_id);
        if (!prior || prior.occurred_at < fact.occurred_at) turns.set(fact.source_thread_id, fact);
      }
      for (const card of state.cards) {
        if (!card.answered_at || !card.run_id) continue;
        const start = Date.parse(card.answered_at);
        const age = Date.now() - start;
        if (!(age >= 0 && age < 300000)) continue;
        const session = (state.sessions || []).find((item) => item.run_id === card.run_id);
        if (!session || (state.activities || []).some((item) => item.bubble_id === session.bubble_id)) continue;
        const turn = turns.get(session.thread_id);
        const active = turn?.turn_state === "open" && Date.parse(turn.occurred_at) >= start;
        for (const [id, item] of last) {
          if (item.id !== card.bubble_id) continue;
          pending.set(id, { start, active, waiting: active || age < 20000 });
        }
      }
      return pending;
    }
    // Background activity must not replace a button under the pointer or move
    // a conversation between pointerdown and click. Only new prompts promote it.
    let priorThreads = new Map();
    function syncThreads(items, markup) {
      const nodes = new Map([...threadList.children].map(row => [row.firstElementChild.dataset.id, row]));
      for (let i = 0; i < items.length; i++) {
        const id = items[i].id;
        let row = nodes.get(id);
        nodes.delete(id);
        if (row?.dataset.markup !== markup[i]) {
          const template = document.createElement("template");
          template.innerHTML = markup[i];
          const next = template.content.firstElementChild;
          if (!row) row = next;
          else {
            row.className = next.className;
            const button = row.firstElementChild;
            if (next.firstElementChild.hasAttribute("aria-current")) button.setAttribute("aria-current", "page");
            else button.removeAttribute("aria-current");
            button.replaceChildren(...next.firstElementChild.childNodes);
            if (!row.children[1] && next.children[1]) row.append(next.children[1]);
            else if (!next.children[1]) row.children[1]?.remove();
          }
          row.dataset.markup = markup[i];
        }
        if (threadList.children[i] !== row) threadList.insertBefore(row, threadList.children[i] || null);
      }
      for (const row of nodes.values()) row.remove();
    }
    function renderSidebar(state, sources, continuations) {
      const items = (state.conversations || []).slice();
      if (view.kind === "chat" && view.id && !items.some((item) => item.id === view.id)) {
        items.unshift({ id: view.id, title: "新对话", fresh: true });
      }
      const pendingIds = new Set(state.cards.filter((card) =>
        ["question", "send", "unresolved"].includes(card.type) && ["open", "failed"].includes(card.status)
      ).map((card) => card.bubble_id));
      const pendingChats = new Set(state.bubbles.filter((bubble) => pendingIds.has(bubble.id))
        .map((bubble) => bubble.conversation_id || state.active_conversation));
      const prompts = new Map(), replies = new Map(), queued = new Map(), stopping = new Set();
      const stoppingIds = new Set((state.activities || []).filter(a => a.stopping).map(a => a.bubble_id));
      for (const b of state.bubbles) {
        const id = b.conversation_id || state.active_conversation;
        if (stoppingIds.has(b.id)) stopping.add(id);
        if (b.role === "user") {
          prompts.set(id, b.id);
          if (b.turn_state === "pending" && !b.start_request) queued.set(id, (queued.get(id) || 0) + 1);
        }
        if (b.role === "agent" && b.kind === "text" && !isLoose(b)) replies.set(id, b.id);
      }
      const rank = item => {
        const prior = priorThreads.get(item.id);
        return prior && prompts.get(item.id) === prior.prompt ? prior.index : -1;
      };
      items.sort((a,b) => rank(a) - rank(b));
      const titles = new Set(), repeated = new Set();
      for (const item of items) {
        if (titles.has(item.title)) repeated.add(item.title);
        titles.add(item.title);
      }
      const nextThreads = new Map();
      const threads = items.map((item, index) => {
        const current = view.kind === "chat" && item.id === view.id;
        const prior = priorThreads.get(item.id);
        const reply = replies.get(item.id);
        const freshReply = (!current || !memory.hidden) && prior && (prior.freshReply || (reply && prior.reply !== reply));
        nextThreads.set(item.id, { index, prompt: prompts.get(item.id), reply, freshReply });
        const running = item.running || continuations.get(item.id)?.waiting;
        const executorLabel = (running || repeated.has(item.title)) && state.executors.find(e => e.id === item.executor_id)?.label;
        const count = queued.get(item.id) || 0;
        return '<div class="side-item' + (current ? " is-current" : "") + '">'
          + '<button data-nav="chat" data-id="' + escapeAttr(item.id) + '" type="button"' + (current ? ' aria-current="page"' : "") + ">"
          + '<span class="item-title" title="' + escapeAttr(item.title) + '">' + escapeText(item.title) + "</span>"
          + (executorLabel ? '<span class="item-executor" title="' + escapeAttr(executorLabel) + '">' + escapeText(executorLabel) + '</span>' : "")
          + (stopping.has(item.id) ? '<span class="item-pending">正在停止</span>'
            : pendingChats.has(item.id) ? '<span class="item-pending">待处理</span>'
            : running ? (count ? '<span class="queue-count">排队 ' + count + '</span>' : "") + '<span class="live-dot" aria-label="进行中"></span>'
            : freshReply ? '<span class="unread-reply">新回复</span>'
            : !executorLabel && item.updated_at && Number.isFinite(Date.parse(item.updated_at)) ? '<span class="item-time">' + shortDate(item.updated_at) + '</span>' : "")
          + "</button>"
          + (item.fresh ? "" : '<button class="item-action" data-nav="archive" data-id="' + escapeAttr(item.id) + '" type="button" aria-label="归档" title="归档"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12v3H2zM3 6v7h10V6M6 9h4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>')
          + "</div>";
      });
      syncThreads(items, threads);
      priorThreads = nextThreads;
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
    function renderChat(state, continuation) {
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
      const followup = !continuation ? "" : continuation.waiting
        ? '<div class="activity pending" role="status"><span class="activity-dot"></span>'
          + (continuation.active ? "正在继续处理" : "已提交回答，等待后续消息")
          + '<span class="elapsed" data-start="' + continuation.start + '" aria-hidden="true"></span></div>'
        : '<div class="activity" role="status">回答已提交，尚未收到后续消息</div>';
      return tasks.map((task) => {
        const stop = task.status === "running"
          ? ' <button class="quiet" data-act="stop" data-task="' + escapeAttr(task.id) + '" type="button">停止</button>'
          : "";
        return '<div class="task" data-task-id="' + escapeAttr(task.id) + '">' + escapeText(task.title) + " · " + escapeText(task.status_line || task.status) + stop + "</div>";
      }).join("") + renderConversation(visible, state.cards, state.activities || [], state.sessions || []) + followup;
    }
    // Several accepted additions can be processed together or in successive
    // executor turns. Never promote these source-only lines to delivered answers.
    function earlierRecord(root, run, bubbles, additions) {
      if (!run.thread_id || run.status !== "completed" || !root.created_at) return "";
      const prefix = root.created_at + "/";
      const group = bubbles.filter(item => item.created_at?.startsWith(prefix));
      const statuses = group.map(item => item.projection).filter(p => p?.source_thread_id === run.thread_id
        && p.association === "bound" && p.entry_kind === "status" && p.turn_state)
        .sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
      const turns = statuses.length / 2;
      if (!Number.isInteger(turns) || turns < 2 || turns > additions + 1) return "";
      const answers = group.filter(item => item.role === "agent" && item.kind === "text").map(item => item.body.trim());
      if (!answers.length) return "";
      const records = lastState.bubbles.filter(item => inConversation(lastState, item) && isLoose(item)
        && item.projection.source_thread_id === run.thread_id && item.projection.speaker === "assistant")
        .map(item => item.projection);
      const earlier = [];
      let previousEnd = -Infinity;
      for (let i = 0; i < statuses.length; i += 2) {
        const start = statuses[i], end = statuses[i + 1];
        const from = Date.parse(start.occurred_at), to = Date.parse(end.occurred_at);
        if (start.turn_state !== "open" || end.turn_state !== "ended" || !end.turn_ok
          || !(from > previousEnd && to >= from)) return "";
        previousEnd = to;
        const lines = records.filter(record => {
          const at = Date.parse(record.occurred_at);
          return from <= at && at <= to;
        });
        if (lines.length !== 1 || !lines[0].requestless || !lines[0].reply) return "";
        const text = lines[0].reply.trim();
        if (i + 2 === statuses.length) {
          if (text !== answers.at(-1)) return "";
        } else if (text && !answers.includes(text)) earlier.push(text);
      }
      if (!earlier.length) return "";
      const count = earlier.length > 1 ? "（" + earlier.length + " 条）" : "";
      return '<details class="earlier bubble agent" data-progress="earlier-' + escapeAttr(root.id)
        + '"><summary>较早回复' + count + '</summary>'
        + earlier.map(text => '<div class="earlier-reply">' + rich(text) + '</div>').join("") + '</details>';
    }
    function renderConversation(bubbles, cards, activities, sessions) {
      const byBubble = new Map();
      for (const session of sessions) {
        if (!byBubble.has(session.bubble_id)) byBubble.set(session.bubble_id, []);
        byBubble.get(session.bubble_id).push(session);
      }
      const additions = new Map();
      const roots = new Map(sessions.filter(s => s.run_id).map(s => [s.run_id, s]));
      const users = new Set(bubbles.filter(b => b.role === "user").map(b => b.id));
      bubbles = bubbles.filter(item => {
        const run = roots.get(item.accepted_steer);
        if (!run || !users.has(run.bubble_id) || item.role !== "user" || item.turn_state !== "done" || byBubble.has(item.id)) return true;
        if (!additions.has(run.bubble_id)) additions.set(run.bubble_id, []);
        additions.get(run.bubble_id).push(item);
        return false;
      });
      let html = "";
      let currentUser = "";
      for (let index = 0; index < bubbles.length; ) {
        const bubble = bubbles[index];
        if (bubble.role === "user") currentUser = bubble.id;
        if (isBoundProgress(bubble) || isShownAnswer(bubble)) {
          // The first fact can change when an older page arrives. The message
          // preceding the trail is stable across backfill and status updates.
          const trailAnchor = bubbles[index - 1]?.id || bubble.id;
          const facts = [];
          const answers = [];
          while (index < bubbles.length && (isBoundProgress(bubbles[index]) || isShownAnswer(bubbles[index]) || isTurnAnswer(bubbles[index], cards))) {
            if (isBoundProgress(bubbles[index])) facts.push(bubbles[index]);
            else answers.push(bubbles[index]);
            index += 1;
          }
          // Older executors emitted a bare marker after the tool events.
          // Preserve it in the log without treating it as an extra operation.
          const marker = bubbles[index];
          if (facts.length && marker && marker.role !== "user" && !marker.projection
            && !cards.some((card) => card.bubble_id === marker.id) && /^tool[/_]?(call|result)$/i.test(marker.body?.trim())) {
            facts.push(marker);
            index += 1;
          }
          if (facts.length) html += renderSourceTrail(facts, false, "", currentUser, trailAnchor);
          for (const answer of answers) html += renderBubble(answer, cards, activities);
          continue;
        }
        const extra = additions.get(bubble.id) || [];
        const appended = extra.map(item => renderBubble({ ...item, note: item.note || "已追加" }, cards, activities)).join("");
        // An open turn may only be a heartbeat. It provides no evidence of a tool step.
        let progress = false;
        for (let i = index + 1; i < bubbles.length && isBoundProgress(bubbles[i]); i++) {
          if (bubbles[i].projection.entry_kind !== "status") { progress = true; break; }
        }
        html += renderBubble(bubble, cards, activities, appended, progress);
        if (bubble.role === "user") html += (lastState.task_groups || []).filter(g => g.origin_bubble_id === bubble.id).map(groupCard).join("");
        if (bubble.role === "user" && bubble.turn_state === "done") {
          const spent = turnDuration(bubble, extra, bubbles, byBubble.get(bubble.id)?.[0]?.dispatched_at);
          if (spent) html += '<div class="turn-time">用时 ' + spent + "</div>";
        }
        if (extra.length && byBubble.get(bubble.id)?.length === 1) {
          html += earlierRecord(bubble, roots.get(extra[0].accepted_steer), bubbles, extra.length);
        }
        if (bubble.role === "user") {
          const runs = byBubble.get(bubble.id) || [];
          for (const run of runs) {
            if (bubble.turn_state === "running" && !["cancelled", "failed"].includes(run.status)) continue;
            const agent = lastState.executors.find((entry) => entry.id === run.executor_id);
            const status = { cancelled: "已停止", failed: "未完成" }[run.status];
            const link = run.thread_id && !(bubbles[index + 1] && isBoundProgress(bubbles[index + 1]))
              ? '<button type="button" class="quiet" data-act="thread" data-thread="' + escapeAttr(run.thread_id) + '">查看执行会话</button>' : "";
            const retry = run.status === "failed"
              ? '<button type="button" class="quiet" data-act="restore-draft" data-bubble="' + escapeAttr(bubble.id) + '">填回草稿</button>' : "";
            if ((!status || run.status === "cancelled") && runs.length === 1 && bubbles[index + 1] && isBoundProgress(bubbles[index + 1])) continue;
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
    function isTurnAnswer(bubble, cards) {
      return bubble.role === "agent" && bubble.kind === "text" && !cards.some((card) => card.bubble_id === bubble.id);
    }
    function turnDuration(root, extras, bubbles, dispatched) {
      const start = Date.parse(String(dispatched || root.created_at || "").split("#")[0]);
      if (!Number.isFinite(start)) return "";
      const attached = new Set(extras.map((item) => item.id));
      let end = start;
      let seen = false;
      for (const item of bubbles) {
        if (item.id === root.id) { seen = true; continue; }
        if (!seen) continue;
        if (item.role === "user" && !attached.has(item.id)) break;
        const stamps = [item.projection && item.projection.occurred_at, ...(String(item.created_at || "").match(/\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z/g) || [])];
        for (const stamp of stamps) {
          const time = Date.parse(stamp);
          if (Number.isFinite(time) && time > end) end = time;
        }
      }
      if (end <= start) return "";
      const seconds = Math.max(1, Math.round((end - start) / 1000));
      if (seconds < 60) return seconds + "秒";
      const minutes = Math.floor(seconds / 60);
      const rest = seconds % 60;
      return rest ? minutes + "分钟 " + rest + "秒" : minutes + "分钟";
    }
    function turnLive(group, currentUser) {
      const thread = group[0] && group[0].projection ? group[0].projection.source_thread_id : "";
      const session = (lastState.sessions || []).find((item) => item.run_id && item.thread_id === thread && item.bubble_id === currentUser);
      if (!session) return false;
      const activity = (lastState.activities || []).find((item) => item.bubble_id === session.bubble_id);
      return activity?.state === "working" || activity?.state === "pending";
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
    const actionLabels = new Map([
      ["search_conversations", "搜索会话"], ["read_conversation_window", "阅读会话"],
      ["read_task_conversation", "查看任务上下文"], ["list_schedules", "查看定时任务"],
      ["create_schedule", "创建定时任务"], ["ask_user", "询问用户"],
      ["send_message", "请求发送消息"], ["bash", "运行命令"],
      ["glob", "查找文件"], ["grep", "搜索内容"], ["read", "读取文件"], ["mcp", "调用外部工具"],
      ["list_mcp_resources", "查看可用资源"], ["cordis_inspect", "检查资源"],
    ]);
    function actionLabel(item) {
      const native = nativeOf(item);
      if (stepKind(native) !== "step" || /^tool[/_]?result$/i.test(native)) return "";
      const name = stepLabel(item).split(" · ")[1]?.split("__").pop() || "";
      if (name === "stay_quiet") return "";
      if (/^tool[/_]?call$/i.test(native)) return actionLabels.get(name.toLowerCase()) || (name ? "调用 " + name.slice(0, 48) : "调用工具");
      return native === "plan" ? "更新计划" : "其他操作";
    }
    function progressView(group, key, quoted, records, currentUser) {
      const counts = new Map();
      let latest = "";
      for (const item of group) {
        if (item.kind !== "activity" || quietStep(item)) continue;
        const action = actionLabel(item);
        if (!action) continue;
        latest = action;
        counts.set(action, (counts.get(action) || 0) + 1);
      }
      const live = !quoted && turnLive(group, currentUser);
      const top = [...counts].sort((a, b) => b[1] - a[1]);
      const total = top.reduce((sum, entry) => sum + entry[1], 0);
      const preview = live ? (latest ? latest + " · " + total + " 次操作" : "") : top.length > 2
        ? total + " 次操作 · " + top.slice(0, 2).map(([label]) => label).join("、") + "等"
        : top.map(([label, n]) => label + (n > 1 ? " " + n + " 次" : "")).join("、");
      const title = quoted ? "进度" : live ? (latest ? "最近操作" : "正在处理") : "执行记录";
      const rows = top.map(([label, n]) => '<div class="step-row"><span>' + escapeText(label) + '</span><span>' + n + ' 次</span></div>').join("");
      const log = '<div class="step-log">' + records + '</div>';
      return '<details class="activity-progress" data-progress="' + escapeAttr(key) + '"><summary>'
        + '<span>' + title + '</span>' + (preview ? '<span class="step-preview">' + escapeText(preview) + '</span>' : "")
        + '</summary><div class="step-body"><div class="step-grid">' + rows + '</div>'
        + (rows ? '<details data-progress="log:' + escapeAttr(key) + '"><summary>详细记录</summary>' + log + '</details>' : log)
        + '</div></details>';
    }
    function renderSourceTrail(group, quoted, threadId, currentUser, trailAnchor) {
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
          const native = nativeOf(item);
          const label = /^tool[/_]?result$/i.test(native) ? "工具返回"
            : /^tool[/_]?call$/i.test(native) ? actionLabel(item)
            : stepKind(native) === "thought" ? "思考记录" : stepLabel(item);
          const detail = [label !== text ? text : "", item.note].filter(Boolean).join("\\n");
          facts.push(detail
            ? '<div class="activity-fact"><details data-progress="' + escapeAttr(item.id) + '"><summary>' + escapeText(label) + '</summary><pre>' + escapeText(detail) + '</pre></details></div>'
            : '<div class="activity-fact">' + escapeText(label) + '</div>');
        } else if (item.body && /^tool[/_]?(call|result)$/i.test(item.body.trim())) {
          facts.push('<div class="activity-fact">' + escapeText([item.body, item.note].filter(Boolean).join(" · ")) + '</div>');
        } else if (item.body) {
          answers.push('<div class="source-body">' + rich(item.body) + '</div>');
        }
      }
      if (hidden) facts.push('<div class="activity-fact is-hidden-count">另有 ' + hidden + ' 条底层记录</div>');
      const factLines = facts.join("");
      const progressKey = "activity:" + trailAnchor;
      const progress = factLines ? progressView(group, progressKey, quoted, factLines, currentUser) : "";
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
    function renderBubble(bubble, cards, activities, appended = "", hasProgress = false) {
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
      const text = bubble.role === "user" ? escapeText(body)
        : bubble.kind === "card" && withoutIds(body) === "cancelled。不会重新执行。" ? "已停止，不会重新执行。" : rich(withoutIds(body));
      if (!card) {
        if (bubble.role !== "user" && !shownAnswer && /^tool[/_]?(call|result)$/i.test(String(body || "").trim())) {
          return '<details class="raw-record" data-progress="marker:' + escapeAttr(bubble.id) + '"><summary>工具记录</summary><pre>' + escapeText(body) + '</pre></details>' + note;
        }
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
                    : hasProgress ? "处理中" : "等待响应";
        const meta = showActivity && !starting ? activityMeta(bubble, activity, state) : "";
        const session = (lastState.sessions || []).find((item) => item.bubble_id === bubble.id && item.run_id);
        const hasRun = Boolean(session);
        const stoppable = showActivity && !starting && hasRun && (state === "working" || state === "pending" || state === "waiting");
        const stop = !stoppable
          ? ""
          : activity && activity.stopping
            ? '<span class="activity-meta">正在停止</span>'
            : '<button class="quiet activity-stop" data-act="stop-turn" data-bubble="' + escapeAttr(bubble.id) + '" type="button">停止</button>';
        const answer = session && cards.findLast((entry) => entry.run_id === session.run_id && entry.answered_at);
        const start = Date.parse(answer?.answered_at || session?.dispatched_at || (bubble.created_at || "").split("#")[0]);
        const timer = Number.isFinite(start) && (state === "working" || state === "pending")
          ? '<span class="elapsed" data-start="' + start + '" aria-hidden="true"></span>' : "";
        const waitingForOutput = !starting && !hasProgress && !answer && !activity?.stopping
          && (state === "working" || state === "pending");
        const caption = waitingForOutput
          ? '<span data-first-output="' + escapeAttr(label) + '">' + label + '</span>'
          : state === "pending" && answer ? "已提交回答，等待后续消息" : label;
        const indicator = showActivity
          ? '<div class="bubble agent"><div class="activity ' + state + '" role="status"><span class="activity-dot" aria-hidden="true"></span>' + caption + timer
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
        const memoryReceipt = bubble.role === "user" && bubble.memory_result
          ? '<div class="turn-time memory-result" role="status">本轮记忆 · ' + escapeText(bubble.memory_result) + '</div>' : "";
        const id = escapeAttr(bubble.id);
        const reply = bubble.role === "agent" && bubble.kind === "text" ? ' data-reply="' + id + '"' : "";
        const canCopy = bubble.kind === "text" && (bubble.role === "user" || bubble.role === "agent");
        const messageActions = canCopy
          ? '<div class="msg-actions"><button class="quiet" data-act="copy-message" data-bubble="' + id + '" type="button">复制</button>'
            + (bubble.role === "user" ? '<button class="quiet" data-act="edit-message" data-bubble="' + id + '" type="button">编辑</button>' : "")
            + "</div>"
          : "";
        return '<div class="msg' + (bubble.role === "user" ? " is-user" : "") + '"><div data-message="' + id + '"' + reply + ' class="bubble ' + klass + '"' + client + ">" + text + note + waitActions + "</div>" + messageActions + "</div>" + appended + memoryReceipt + indicator;
      }
      const thread = card.payload && card.payload.thread_id
        ? ' data-thread="' + escapeAttr(card.payload.thread_id) + '"'
        : "";
      const open = card.status === "open" || card.status === "failed";
      const source = card.type === "unresolved" && open
        ? " unresolved"
        : card.type === "session" || (!open && card.type !== "schedule") ? " settled" : "";
      const owner=card.run_id && (lastState.task_groups||[]).find(g=>g.steps.some(s=>s.run_id===card.run_id));
      const step=owner?.steps?.find(s=>s.run_id===card.run_id);
      const attribution=step ? escapeText(owner.goal.slice(0,50)+" · "+(step.key==="__summary"?"汇总":"步骤 "+(owner.steps.indexOf(step)+1))+" · "+(lastState.executors.find(e=>e.id===step.executor_id)?.label||step.executor_id))+" · " : "";
      const kicker = open ? attribution+cardKicker(card) : "";
      const answeredGroup = card.status === "done" && Array.isArray(card.payload?.answer)
        && card.payload.answer.filter((entry) => entry.selected?.length || entry.custom).length > 1;
      const lead = card.type === "schedule" || ((open || answeredGroup) && card.type === "question" && repeatsPrompt(card, body))
        ? ""
        : "<div>" + rich(withoutIds(body)) + "</div>";
      return '<div class="bubble card' + source + '" data-message="' + escapeAttr(bubble.id) + '" data-card="' + escapeAttr(card.id) + '"' + thread + ">"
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
      if (card.type === "send") return "待确认的消息";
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
      const updated = activity && activity.updated_at ? minutesSince(activity.updated_at, now) : null;
      if (updated !== null && (state === "working" || state === "pending")) {
        if (updated >= 1) parts.push("最近更新 " + updated + " 分钟前");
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
        if (card.type === "question" && card.status === "expired" && card.payload?.notice === "这道题已经结束，不用再答") notice = "";
        if (card.type === "question" && card.status === "done" && Array.isArray(card.payload?.answer)) {
          const answers = card.payload.answer.flatMap((answer) => {
            const question = card.payload.items?.find((item) => item.id === answer.id);
            const chosen = (answer.selected || []).map((value) => question?.option_labels?.[value] || value);
            const value = [...chosen, answer.custom].filter(Boolean).join("、");
            return value ? [{ prompt: question?.prompt || "", value }] : [];
          });
          if (answers.length > 1) {
            const rows = answers.map(({ prompt, value }) =>
              '<dt>' + escapeText(prompt) + '</dt><dd>' + escapeText(value) + '</dd>').join("");
            return '<details class="answered-choice" data-progress="answers:' + escapeAttr(card.id) + '">'
              + '<summary><span>你的回答</span>' + escapeText(answers.map((entry) => entry.value).join(" · "))
              + '</summary><dl>' + rows + '</dl></details>' + notice;
          }
          if (answers.length) return '<div class="answered-choice"><span>你的回答</span>' + escapeText(answers[0].value) + '</div>' + notice;
        }
        const openThread = card.type === "send" && card.status === "checking" && card.payload && card.payload.review
          ? ' <button class="quiet" data-act="thread" type="button">查看原会话</button>'
          : "";
        return '<div class="card-meta">' + escapeText(statusLabel(card)) + "</div>" + notice + openThread;
      }
      if (card.type === "send") {
        const draftText = card.payload.text || "";
        const lines = draftText.split("\\n");
        const full = '<blockquote class="send-draft">' + escapeText(draftText) + '</blockquote>';
        const preview = lines.length > 5 || draftText.length > 200
          ? '<details class="draft-preview" data-progress="draft:' + escapeAttr(card.id) + '"><summary>'
            + '<span class="draft-excerpt">' + escapeText(Array.from(lines.slice(0, 5).join("\\n")).slice(0, 200).join("").trimEnd()) + '…</span>'
            + '<span class="show-draft">查看全文 · ' + Array.from(draftText).length + ' 字</span><span class="hide-draft">收起全文</span></summary>' + full + '</details>'
          : full;
        return notice + preview + '<div class="card-actions"><button class="quiet" data-act="cancel" type="button">不发</button><button data-act="confirm" type="button">确认发送</button></div>';
      }
      if (card.type !== "question") return '<div class="card-meta">' + escapeText(statusLabel(card)) + "</div>";
      return renderQuestion(card, notice);
    }
    function renderQuestion(card, notice) {
      const source = card.payload && card.payload.source;
      if (source !== "run" && source !== "schedule" && source !== "group") {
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
      const answer = answerable ? '<span class="answer-hint"></span><button data-act="answer" type="button">提交回答</button>' : "";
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
      jumpLatest.hidden = view.kind !== "chat" || atLatest();
      if (jumpLatest.hidden) unread = false;
      const label = unread ? "有新回复"
        : chat.querySelector(".activity.waiting") ? "等你回答"
        : chat.querySelector(".activity.unresolved") ? "结果待确认"
        : chat.querySelector(".activity.working, .activity.pending") ? "处理中" : "";
      if (label) jumpLatest.dataset.label = label;
      else delete jumpLatest.dataset.label;
      jumpLatest.setAttribute("aria-label", label ? label + "，回到最新" : "回到最新");
    }
    conversation.addEventListener("scroll", syncJump, { passive: true });
    chat.addEventListener("toggle", syncJump, true);
    chat.addEventListener("click", (event) => {
      const summary = event.target.closest("summary");
      const details = summary && summary.parentElement;
      if (!details || details.tagName !== "DETAILS") return;
      const viewBox = conversation.getBoundingClientRect();
      const follow = atLatest() || summary.getBoundingClientRect().bottom > viewBox.bottom - 96;
      const held = conversation.scrollTop;
      requestAnimationFrame(() => {
        if (!details.open || !follow) return;
        // A later scroll means the reader already moved on.
        if (Math.abs(conversation.scrollTop - held) > 1) return;
        const box = details.getBoundingClientRect();
        const next = conversation.getBoundingClientRect();
        if (box.bottom > next.bottom - 8) conversation.scrollTop += box.bottom - next.bottom + 16;
        syncJump();
      });
    });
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
      } catch (error) {
        sendWait.hidden = false;
        sendWait.textContent = error?.starting ? error.message : "连接中断，正在重试…";
      }
    }
    function updateTimers() {
      for (const node of chat.querySelectorAll(".elapsed")) {
        const seconds = Math.max(0, Math.floor((Date.now() - Number(node.dataset.start)) / 1000));
        const text = seconds < 60 ? seconds + " 秒" : Math.floor(seconds / 60) + " 分 " + seconds % 60 + " 秒";
        if (node.textContent !== text) node.textContent = text;
        const caption = node.previousElementSibling;
        if (caption?.hasAttribute("data-first-output")) {
          const label = seconds >= 15 ? "等待执行器响应" : caption.dataset.firstOutput;
          if (caption.textContent !== label) caption.textContent = label;
        }
      }
    }
    async function poll() {
      await update();
      const running = chat.querySelector(".activity.working, .activity.pending") ||
        lastState?.conversations?.some(item => item.running);
      window.setTimeout(poll, running && !document.hidden ? 600 : 1000);
    }
    poll();
  </script>
</body>
</html>`;
}
