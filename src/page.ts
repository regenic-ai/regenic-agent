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

export function agentPageHtml(): string {
  return `<!doctype html>
<html lang="zh">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>助手</title>
  <style>
    :root {
      color-scheme: light;
      --chrome: #fcfcfc;
      --elevated: #ffffff;
      --ink: #1c1c1c;
      --ink-68: #1c1c1cad;
      --ink-56: #1c1c1c8f;
      --ink-40: #1c1c1c66;
      --wash-6: #1c1c1c0f;
      --wash-8: #1c1c1c14;
      --line-8: #1c1c1c14;
      --user: #126fd4;
      --orange: #e5620d;
      --danger-soft: #fd690f14;
      --text: var(--ink);
      --muted: var(--ink-68);
      --subtle: var(--ink-56);
      --shadow-control: 0 1px 3px #1c1c1c1f;
      --shadow-inline: 0 4px 12px -1px #1c1c1c14, 0 2px 4px -2px #1c1c1c0f, 0 0 0 1px #1c1c1c0a;
      --shadow-pop: 0 10px 20px -3px #1c1c1c1a, 0 4px 6px -4px #1c1c1c14, 0 0 0 1px #1c1c1c14;
      --font: "XVF", -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Segoe UI", system-ui, sans-serif;
      --ease: cubic-bezier(0.2, 0, 0, 1);
      --chevron: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'><path d='M3 4.5 6 7.5 9 4.5' fill='none' stroke='%231c1c1c66' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/></svg>");
      --spark: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><path d='M8 2.2c.4 2.6 1.4 3.6 4 4-2.6.4-3.6 1.4-4 4-.4-2.6-1.4-3.6-4-4 2.6-.4 3.6-1.4 4-4Z' fill='none' stroke='%231c1c1c' stroke-width='1.3' stroke-linejoin='round'/><path d='M12.6 10.6c.15.9.5 1.25 1.4 1.4-.9.15-1.25.5-1.4 1.4-.15-.9-.5-1.25-1.4-1.4.9-.15 1.25-.5 1.4-1.4Z' fill='%231c1c1c'/></svg>");
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html, body { height: 100%; }
    body {
      margin: 0;
      display: flex;
      flex-direction: column;
      background: var(--chrome);
      color: var(--text);
      font-family: var(--font);
      font-size: 15px;
      font-weight: 420;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    button, select, textarea, input { font: inherit; color: inherit; }
    button { cursor: pointer; }
    button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid #1e86fc; outline-offset: 2px; }
    textarea:focus, textarea:focus-visible { outline: none; }
    button:disabled { cursor: default; }
    header {
      flex: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 16px 32px 4px;
      background: transparent;
    }
    .heading { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .mark {
      display: grid;
      width: 32px;
      height: 32px;
      flex: none;
      place-items: center;
      border-radius: 10px;
      background: var(--elevated);
      box-shadow: var(--shadow-inline);
      color: var(--text);
    }
    .mark svg { width: 16px; height: 16px; }
    .heading strong { display: block; font-size: 15px; font-weight: 600; letter-spacing: -0.01em; line-height: 20px; }
    .heading small { display: block; margin-top: 1px; color: var(--subtle); font-size: 12px; font-weight: 400; }
    #memory-toggle {
      height: 28px;
      padding: 0 10px;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--text);
      font-size: 13px;
      font-weight: 500;
    }
    #memory-toggle:hover, #memory-toggle[aria-expanded="true"] { background: var(--wash-6); }
    .conversation { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
    .content { max-width: 720px; margin: 0 auto; padding: 20px 32px 8px; }
    .notice {
      display: flex;
      gap: 12px;
      align-items: flex-start;
      margin-bottom: 20px;
      padding: 12px 14px;
      border-radius: 14px;
      background: var(--danger-soft);
      box-shadow: var(--shadow-inline);
      color: var(--text);
      font-size: 13px;
      line-height: 1.6;
    }
    .notice-icon {
      flex: none;
      display: grid;
      place-items: center;
      width: 22px;
      height: 22px;
      border-radius: 999px;
      background: var(--orange);
      color: #fff;
      font-size: 13px;
      font-weight: 600;
    }
    .notice strong { display: block; color: var(--text); font-size: 13px; font-weight: 600; }
    #chat { display: flex; flex-direction: column; gap: 20px; }
    .bubble { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 22px; }
    .bubble.user {
      align-self: flex-end;
      max-width: 80%;
      padding: 10px 16px;
      border-radius: 18px;
      background: var(--user);
      color: #fff;
    }
    .bubble.user .note { color: #ffffffd0; opacity: 1; }
    .activity { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 9px; color: var(--muted); font-size: 13px; }
    .activity-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: currentColor; animation: activity-pulse 1.4s ease-in-out infinite; }
    .activity.waiting .activity-dot, .activity.unresolved .activity-dot, .activity.ended .activity-dot, .activity.failed .activity-dot { animation: none; }
    .activity.waiting, .activity.unresolved { color: var(--orange); }
    .activity.failed { color: var(--orange); }
    .activity-meta { color: var(--subtle); font-size: 12px; }
    .activity-meta::before { content: "·"; margin-right: 9px; }
    .activity-fact { margin: 0; color: var(--muted); font-size: 12px; line-height: 18px; }
    .activity-fact summary, .activity-progress > summary, .card-hint summary, .raw-record > summary { cursor: pointer; }
    .activity-progress > summary, .card-hint summary, .raw-record > summary { color: var(--subtle); font-size: 12px; }
    .bubble.answer { font-size: 15px; }
    .activity-fact pre, .raw-record pre { margin: 6px 0 0; max-height: 160px; overflow: auto; white-space: pre-wrap; word-break: break-word; color: var(--subtle); font: 12px/18px ui-monospace, monospace; }
    .source-trail {
      align-self: stretch;
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-left: 40px;
      padding: 8px 12px;
      border-radius: 12px;
      box-shadow: inset 0 0 0 1px var(--line-8);
    }
    .source-trail.is-plain { padding: 0; border-radius: 0; box-shadow: none; gap: 2px; }
    .source-trail.source-section { margin-top: 8px; }
    .bubble.agent:has(.activity) + .source-trail { margin-top: -12px; }
    .source-label { color: var(--subtle); font-size: 12px; line-height: 18px; }
    .source-body { max-height: 220px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text); font-size: 14px; line-height: 22px; }
    .source-trail .source-body + .source-body,
    .source-trail .activity-fact + .source-body,
    .source-trail .source-body + .activity-fact { padding-top: 6px; box-shadow: inset 0 1px 0 var(--line-8); }
    .source-trail .source-open { align-self: flex-start; margin: 2px 0 0; padding: 0; }
    .bubble.card.unresolved { box-shadow: var(--shadow-inline), inset 3px 0 0 var(--orange); }
    .bubble.card.settled { background: transparent; box-shadow: inset 0 0 0 1px var(--line-8); color: var(--muted); }
    .card-title { display: block; margin-bottom: 2px; color: var(--text); font-size: 14px; font-weight: 600; }
    .card-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
    .card-actions button:not(.quiet):not(#send):not(.retry) { margin: 0; }
    .card-actions button.outline:not(#send):not(.retry) { background: transparent; color: var(--text); box-shadow: inset 0 0 0 1px var(--line-8); }
    .card-actions button.outline:not(#send):not(.retry):hover:not(:disabled) { background: var(--wash-6); }
    .card-hint { margin-top: 8px; color: var(--subtle); font-size: 12px; line-height: 18px; }
    button:disabled { opacity: .5; }
    @keyframes activity-pulse { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
    @media (prefers-reduced-motion: reduce) { .activity-dot { animation: none; } }
    .bubble.agent, .bubble.system, .bubble.card.is-starter {
      position: relative;
      align-self: stretch;
      max-width: none;
      margin: 0;
      padding: 3px 0 0 40px;
      border: 0;
      border-radius: 0;
      background: transparent;
      box-shadow: none;
      color: var(--text);
    }
    .bubble.agent::before, .bubble.system::before, .bubble.card.is-starter::before {
      content: "";
      position: absolute;
      left: 0;
      top: 0;
      width: 28px;
      height: 28px;
      border-radius: 999px;
      background: var(--elevated) var(--spark) center / 14px 14px no-repeat;
      box-shadow: var(--shadow-control);
    }
    .bubble.card:not(.is-starter) {
      align-self: stretch;
      width: auto;
      max-width: 640px;
      margin-left: 40px;
      padding: 14px 16px;
      border: 0;
      border-radius: 14px;
      background: var(--elevated);
      box-shadow: var(--shadow-inline);
    }
    button.quiet {
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--muted);
      padding: 6px 10px;
    }
    button.quiet:hover { background: var(--wash-6); color: var(--text); }
    button:not(.quiet):not(#send):not(.retry) {
      height: 32px;
      margin: 12px 8px 0 0;
      padding: 0 14px;
      border: 0;
      border-radius: 999px;
      background: var(--ink);
      color: var(--chrome);
      font-size: 13px;
      font-weight: 500;
    }
    button:not(.quiet):not(#send):not(.retry):hover:not(:disabled) { background: #000; }
    .bubble.card.is-starter button[data-act="suggest"] {
      display: flex;
      align-items: center;
      width: 100%;
      height: auto;
      margin: 0;
      padding: 10px 4px;
      border: 0;
      border-radius: 10px;
      background: transparent;
      color: var(--muted);
      font-size: 13px;
      font-weight: 400;
      line-height: 1.45;
      text-align: left;
    }
    .bubble.card.is-starter button[data-act="suggest"] + button[data-act="suggest"] { box-shadow: inset 0 1px 0 var(--line-8); }
    .bubble.card.is-starter button[data-act="suggest"]:hover { background: var(--wash-6); color: var(--text); box-shadow: none; }
    .card input[data-custom] {
      display: block;
      width: 100%;
      margin-top: 8px;
      padding: 8px 12px;
      border: 0;
      border-radius: 10px;
      background: var(--wash-6);
      color: var(--text);
    }
    .card input[data-custom]:focus { box-shadow: 0 0 0 1px #1c1c1c1f; }
    .card label {
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 6px 0 0;
      padding: 8px 10px;
      border-radius: 10px;
    }
    .card label:hover { background: var(--wash-6); }
    .card .note { color: var(--orange); opacity: 1; }
    .note { display: block; margin-top: 6px; color: var(--subtle); font-size: 12px; }
    .outgoing {
      align-self: flex-end;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 6px;
      max-width: 80%;
    }
    .outgoing .bubble.user { max-width: 100%; }
    .outgoing .note { margin: 0; }
    button.retry {
      border: 0;
      padding: 0;
      background: transparent;
      color: var(--orange);
      font-size: 13px;
      font-weight: 500;
    }
    button.retry:hover { text-decoration: underline; }
    .task {
      align-self: center;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 4px 12px;
      border-radius: 999px;
      background: var(--wash-6);
      color: var(--subtle);
      font-size: 12px;
      line-height: 18px;
    }
    .task button.quiet { height: auto; padding: 0; border-radius: 0; color: var(--text); font-size: 12px; font-weight: 500; }
    .task button.quiet:hover { background: transparent; text-decoration: underline; }
    #memory {
      margin: 0 0 20px 40px;
      padding: 14px 16px;
      border-radius: 14px;
      background: var(--elevated);
      box-shadow: var(--shadow-inline);
    }
    #memory h2 { margin: 0 0 8px; color: var(--subtle); font-size: 12px; font-weight: 500; }
    #memory pre { margin: 0 0 16px; white-space: pre-wrap; overflow-wrap: anywhere; font: 13px/1.6 inherit; }
    #memory pre:last-child { margin-bottom: 0; }
    .composer-wrap {
      flex: none;
      padding: 0 32px 20px;
      background: linear-gradient(to bottom, transparent, var(--chrome) 16px);
    }
    #composer {
      display: grid;
      gap: 6px;
      max-width: 720px;
      margin: 0 auto;
      padding: 12px 12px 10px 16px;
      border: 0;
      border-radius: 20px;
      background: var(--elevated);
      box-shadow: var(--shadow-inline);
      cursor: text;
      transition: box-shadow 150ms var(--ease);
    }
    #composer:focus-within { box-shadow: var(--shadow-pop); }
    #draft {
      display: block;
      width: 100%;
      min-height: 24px;
      max-height: 200px;
      padding: 2px 0;
      border: 0;
      resize: none;
      background: transparent;
      color: var(--text);
      font-size: 15px;
      line-height: 22px;
    }
    #draft::placeholder { color: var(--ink-40); }
    .composer-bottom { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 32px; }
    .composer-tools { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .composer-tools:has(#send-wait:not([hidden])) .composer-hint { display: none; }
    .composer-hint { min-width: 0; overflow: hidden; color: var(--ink-40); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
    .composer-tools .note { display: inline; margin: 0; color: var(--subtle); }
    #executor {
      -webkit-appearance: none;
      appearance: none;
      max-width: 200px;
      height: 28px;
      margin: 0;
      padding: 0 22px 0 8px;
      border: 0;
      border-radius: 8px;
      background: transparent var(--chevron) right 6px center / 12px 12px no-repeat;
      color: var(--text);
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    #executor:hover, #executor:focus { background-color: var(--wash-6); outline: none; }
    #send {
      display: grid;
      width: 32px;
      height: 32px;
      flex: none;
      place-items: center;
      padding: 0;
      border: 0;
      border-radius: 999px;
      background: var(--ink);
      color: var(--chrome);
    }
    #send svg { width: 16px; height: 16px; }
    #send:hover:not(:disabled) { background: #000; }
    #send:active:not(:disabled) { transform: scale(0.94); }
    #send:disabled { background: var(--wash-8); color: var(--ink-40); opacity: 1; }
    @media (max-width: 560px) {
      header { padding: 12px 16px 4px; }
      .content { padding: 16px 16px 8px; }
      .composer-wrap { padding: 0 16px 16px; }
      .heading small, .composer-hint { display: none; }
      .bubble.user, .outgoing { max-width: 94%; }
      #executor { max-width: 120px; }
      .bubble.card:not(.is-starter), #memory { margin-left: 0; }
    }
    :root[data-theme="dark"] {
      color-scheme: dark;
      --chrome: #1c1c1c;
      --elevated: #262626;
      --ink: #f2f2f2;
      --ink-68: #f2f2f2ad;
      --ink-56: #f2f2f28f;
      --ink-40: #f2f2f266;
      --wash-6: #ffffff14;
      --wash-8: #ffffff1f;
      --line-8: #ffffff14;
      --user: #3b8eef;
      --danger-soft: #e5620d24;
      --shadow-control: 0 1px 3px #00000080;
      --shadow-inline: 0 4px 12px -1px #00000080, 0 0 0 1px #ffffff14;
      --shadow-pop: 0 10px 20px -3px #000000a6, 0 0 0 1px #ffffff1f;
      --chevron: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'><path d='M3 4.5 6 7.5 9 4.5' fill='none' stroke='%23f2f2f266' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/></svg>");
      --spark: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><path d='M8 2.2c.4 2.6 1.4 3.6 4 4-2.6.4-3.6 1.4-4 4-.4-2.6-1.4-3.6-4-4 2.6-.4 3.6-1.4 4-4Z' fill='none' stroke='%23f2f2f2' stroke-width='1.3' stroke-linejoin='round'/><path d='M12.6 10.6c.15.9.5 1.25 1.4 1.4-.9.15-1.25.5-1.4 1.4-.15-.9-.5-1.25-1.4-1.4.9-.15 1.25-.5 1.4-1.4Z' fill='%23f2f2f2'/></svg>");
    }
    :root[data-theme="dark"] button:not(.quiet):not(#send):not(.retry):not(.outline):hover:not(:disabled),
    :root[data-theme="dark"] #send:hover:not(:disabled) { background: #fff; color: #1c1c1c; }
  </style>
</head>
<body>
  <header>
    <div class="heading"><span class="mark" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M8 2.2c.4 2.6 1.4 3.6 4 4-2.6.4-3.6 1.4-4 4-.4-2.6-1.4-3.6-4-4 2.6-.4 3.6-1.4 4-4Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M12.6 10.6c.15.9.5 1.25 1.4 1.4-.9.15-1.25.5-1.4 1.4-.15-.9-.5-1.25-1.4-1.4.9-.15 1.25-.5 1.4-1.4Z" fill="currentColor"/></svg></span><div><strong>助手</strong><small>你的任务与对话</small></div></div>
    <div class="header-actions">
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
    <textarea id="draft" aria-label="输入消息" placeholder="交代一件事…" rows="1"></textarea>
    <div class="composer-bottom">
      <div class="composer-tools">
        <select id="executor" aria-label="选择执行器" hidden></select>
        <span class="composer-hint">Enter 发送 · Shift + Enter 换行</span>
        <span id="send-wait" class="note" role="status">正在连接…</span>
      </div>
      <button id="send" type="submit" disabled aria-label="发送"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3.4M3.8 7.4 8 3.2l4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
    </div>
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
      fitDraft();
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
      if (button.dataset.act === "wait-queued") {
        return;
      }
      if (button.dataset.act === "retarget" || button.dataset.act === "cancel-queued" || button.dataset.act === "retry-queued" || button.dataset.act === "check-queued") {
        button.disabled = true;
        const action = button.dataset.act === "retarget" ? "retarget"
          : button.dataset.act === "cancel-queued" ? "cancel"
            : button.dataset.act === "retry-queued" ? "retry"
              : "check";
        await fetch("/api/messages/" + encodeURIComponent(button.dataset.bubble || "") + "/" + action, { method: "POST" });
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
        const threadId = button.dataset.thread || (card && card.dataset.thread) || "";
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
      const lock = () => {
        const group = [...card.querySelectorAll("button[data-act]")].filter((item) => item.dataset.act !== "thread");
        for (const item of group) item.disabled = true;
        return () => { for (const item of group) item.disabled = false; };
      };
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
      const unlock = lock();
      try {
        await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ answers }),
        });
      } finally {
        unlock();
      }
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
      }).join("") + renderConversation(state.bubbles, state.cards, state.activities || [], state.sessions || []));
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
    function renderConversation(bubbles, cards, activities, sessions) {
      let html = "";
      const loose = [];
      for (let index = 0; index < bubbles.length; ) {
        const bubble = bubbles[index];
        const projection = bubble.projection;
        if (projection && projection.association === "unbound") {
          loose.push(bubble);
          index += 1;
          continue;
        }
        if (isBoundProgress(bubble) || isShownAnswer(bubble)) {
          const facts = [];
          const answers = [];
          while (index < bubbles.length && (isBoundProgress(bubbles[index]) || isShownAnswer(bubbles[index]))) {
            if (isShownAnswer(bubbles[index])) answers.push(bubbles[index]);
            else facts.push(bubbles[index]);
            index += 1;
          }
          for (const answer of answers) html += renderBubble(answer, cards, activities);
          if (facts.length) html += renderSourceTrail(facts, false, "");
          continue;
        }
        html += renderBubble(bubble, cards, activities);
        index += 1;
      }
      html += renderLooseSources(loose);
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
    function renderLooseSources(bubbles) {
      const groups = [];
      for (const bubble of bubbles) {
        const threadId = bubble.projection && bubble.projection.source_thread_id
          ? bubble.projection.source_thread_id
          : "";
        let group = null;
        for (const item of groups) {
          if (item.threadId === threadId) group = item;
        }
        if (!group) {
          group = { threadId: threadId, bubbles: [] };
          groups.push(group);
        }
        group.bubbles.push(bubble);
      }
      return groups.map((group) => renderSourceTrail(group.bubbles, true, group.threadId)).join("");
    }
    function protocolRecord(note) {
      return typeof note === "string" && /(^|\\n)(?:SAY|NOTE|QUIET|ASK|SEND|TASK|REMEMBER)(?:\\n| )/.test(note);
    }
    function renderSourceTrail(group, quoted, threadId) {
      const message = group.find((item) => item.kind === "source");
      const boundRecord = message && message.projection && message.projection.display === "record";
      const boundNotes = boundRecord
        ? group.filter((item) => item.kind === "source" && item.projection && item.projection.display === "record" && item.note)
        : [];
      const rawNote = !boundRecord && message && (message.projection && message.projection.fold_note || protocolRecord(message.note))
        ? message.note
        : "";
      const caption = boundRecord
        ? ""
        : message
          ? (rawNote ? "来源会话，未归属到某一轮" : (message.note || "来源会话，未归属到某一轮"))
          : (quoted ? "来源会话" : "");
      const answers = [];
      const facts = [];
      for (const item of group) {
        if (item.kind === "activity") {
          const text = caption && item.body.indexOf("来源会话 · ") === 0 ? item.body.slice("来源会话 · ".length) : item.body;
          facts.push(item.note
            ? '<div class="activity-fact"><details data-progress="' + escapeAttr(item.id) + '"><summary>' + escapeText(text) + '</summary><pre>' + escapeText(item.note) + '</pre></details></div>'
            : '<div class="activity-fact">' + escapeText(text) + '</div>');
        } else if (item.body) {
          answers.push('<div class="source-body">' + escapeText(item.body) + '</div>');
        }
      }
      const factLines = facts.join("");
      const progressKey = group.map((item) => item.id).join(" ");
      const progress = factLines
        ? '<details class="activity-progress" data-progress="' + escapeAttr(progressKey) + '"><summary>进度</summary>' + factLines + '</details>'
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
      // Older welcome messages may contain a stale executor warning; the live banner owns this state.
      const body = card && card.type === "starter"
        ? bubble.body.replace(/\\n*还没有能对话的执行器。去应用里装一个 Agent，你留下的话会在它就绪后接着处理。/, "")
        : bubble.body;
      const shownAnswer = bubble.projection && bubble.projection.entry_kind === "message" && bubble.projection.delivery === "shown";
      const klass = bubble.role === "user" ? "user" : (shownAnswer ? "agent answer" : "agent");
      const status = bubble.note || "";
      const raw = bubble.projection && bubble.projection.fold_note
        || status && /(^|\\n)(?:SAY|NOTE|QUIET|ASK|SEND|TASK|REMEMBER)(?:\\n| )/.test(status);
      const note = raw
        ? '<details class="raw-record" data-progress="' + escapeAttr(bubble.id) + '"><summary>原始记录</summary><pre>' + escapeText(status) + "</pre></details>"
        : (status ? '<span class="note">' + escapeText(status) + "</span>" : "");
      const client = bubble.client_id ? ' data-client="' + escapeAttr(bubble.client_id) + '"' : "";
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
            ? "等待你的回答"
            : state === "unresolved"
              ? "结果尚未确认"
              : state === "ended"
                ? "这一轮已结束"
                : state === "failed"
                  ? "这一轮没有完成"
                  : state === "working"
                  ? "执行器正在运行"
                  : "等待执行器响应";
        const meta = showActivity && !starting ? activityMeta(bubble, activity, state) : "";
        const indicator = showActivity
          ? '<div class="bubble agent"><div class="activity ' + state + '" role="status"><span class="activity-dot" aria-hidden="true"></span>' + label
            + (meta ? '<span class="activity-meta">' + escapeText(meta) + "</span>" : "") + '</div></div>'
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
        return '<div class="bubble ' + klass + '"' + client + ">" + escapeText(body) + note + waitActions + "</div>" + indicator;
      }
      const thread = card.payload && card.payload.thread_id
        ? ' data-thread="' + escapeAttr(card.payload.thread_id) + '"'
        : "";
      const starter = card.type === "starter" ? " is-starter" : "";
      const source = card.type === "source"
        ? (card.payload && card.payload.output === "unresolved" && card.status === "open" ? " unresolved" : " settled")
        : "";
      return '<div class="bubble card' + starter + source + '" data-card="' + escapeAttr(card.id) + '"' + thread + '><div>'
        + escapeText(body) + "</div>" + renderCard(card) + "</div>";
    }
    function minutesSince(value, now) {
      const time = Date.parse(String(value || "").split("#")[0]);
      return Number.isFinite(time) ? Math.max(0, Math.floor((now - time) / 60000)) : null;
    }
    function activityMeta(bubble, activity, state) {
      const now = Date.now();
      const parts = [];
      const elapsed = minutesSince(bubble.created_at, now);
      if (elapsed !== null && elapsed >= 1) parts.push("已 " + elapsed + " 分钟");
      const updated = activity && activity.updated_at ? minutesSince(activity.updated_at, now) : null;
      if (updated !== null && (state === "working" || state === "pending")) {
        parts.push(updated < 1 ? "刚有更新" : "最近更新 " + updated + " 分钟前");
      }
      return parts.join(" · ");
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
      if (card.type === "source") {
        if (card.payload && card.payload.output === "truncated" && card.status === "open") {
          const thread = card.payload.thread_id
            ? '<button class="quiet" data-act="thread" type="button">打开原会话</button>'
            : "";
          const notice = card.payload.notice
            ? '<div class="note">' + escapeText(card.payload.notice) + "</div>"
            : "";
          return '<div class="card-actions"><button data-act="continue" type="button">继续这一轮</button>' + thread + "</div>" + notice;
        }
        const open = card.payload && card.payload.output === "unresolved" && card.status === "open";
        const waiting = open && Boolean(card.payload.requested);
        const disabled = waiting ? " disabled" : "";
        const openThread = card.payload && card.payload.thread_id
          ? '<button' + (open ? "" : ' class="quiet"') + ' data-act="thread" type="button">打开原会话</button>'
          : "";
        const choice = open
          ? '<button class="outline" data-act="release" type="button"' + disabled + '>先继续</button>'
            + '<button class="quiet" data-act="leave" type="button"' + disabled + '>结束这一轮</button>'
          : "";
        const notice = open && card.payload.notice
          ? '<div class="note">' + escapeText(card.payload.notice) + "</div>"
          : "";
        const hint = open
          ? '<details class="card-hint"><summary>说明</summary>先继续：不再等这一轮，接着处理你的下一条。结束这一轮：停止并退出。都不会重新执行。</details>'
          : "";
        return openThread || choice ? '<div class="card-actions">' + openThread + choice + "</div>" + notice + hint : "";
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
      const openThread = card.payload && card.payload.thread_id
        ? '<button class="quiet" data-act="thread" type="button">打开原会话</button>'
        : "";
      const rendered = items.map((item) => {
        const blocked = !item.id || item.read_only === true;
        if (blocked) {
          return '<div data-unnamed="1"><div>' + escapeText(item.prompt || "")
            + '</div><div class="note">这道题没有可提交的身份，不能在这里回答。</div></div>';
        }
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
      }).join("");
      const answerable = items.some((item) => item.id && item.read_only !== true);
      const answer = answerable ? '<button data-act="answer" type="button">回答</button>' : "";
      return notice + rendered + openThread + (openThread && answer ? " " : "") + answer;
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
