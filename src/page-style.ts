/** Chat page styles. Markup and behavior stay in page.ts. */
export const AGENT_PAGE_CSS = `
    :root {
      color-scheme: light;
      --bg: #ffffff;
      --side: #f9f9f9;
      --elevated: #ffffff;
      --ink: #0d0d0d;
      --muted: #0d0d0d9e;
      --subtle: #0d0d0d73;
      --faint: #0d0d0d4d;
      --wash: #0d0d0d0d;
      --wash-strong: #0d0d0d17;
      --line: #0d0d0d14;
      --accent: #0d0d0d;
      --warn: #c2410c;
      --live: #2563eb;
      --shadow: 0 1px 2px #0d0d0d0a, 0 0 0 1px #0d0d0d12;
      --shadow-pop: 0 8px 24px -6px #0d0d0d24, 0 0 0 1px #0d0d0d14;
      --font: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Segoe UI", system-ui, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
      --ease: cubic-bezier(0.2, 0, 0, 1);
      --clock: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='6.2' fill='none' stroke='black' stroke-width='1.4'/><path d='M8 4.8V8l2.2 1.4' fill='none' stroke='black' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/></svg>");
      --chevron: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'><path d='M3 4.5 6 7.5 9 4.5' fill='none' stroke='%230d0d0d73' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/></svg>");
    }
    :root[data-theme="dark"] {
      color-scheme: dark;
      --bg: #212121;
      --side: #181818;
      --elevated: #2a2a2a;
      --ink: #ececec;
      --muted: #ecececa6;
      --subtle: #ececec7a;
      --faint: #ececec52;
      --wash: #ffffff0f;
      --wash-strong: #ffffff1c;
      --line: #ffffff14;
      --accent: #ececec;
      --warn: #fb923c;
      --live: #60a5fa;
      --shadow: 0 0 0 1px #ffffff14;
      --shadow-pop: 0 8px 24px -6px #00000099, 0 0 0 1px #ffffff1c;
      --chevron: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'><path d='M3 4.5 6 7.5 9 4.5' fill='none' stroke='%23ececec7a' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/></svg>");
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html, body { height: 100%; }
    body {
      margin: 0;
      display: flex;
      overflow: hidden;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--font);
      font-size: 14px;
      line-height: 1.6;
      -webkit-font-smoothing: antialiased;
    }
    button, select, textarea, input { font: inherit; color: inherit; }
    button { cursor: pointer; }
    button:disabled { cursor: default; opacity: .45; }
    button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid var(--live); outline-offset: 1px; }
    textarea:focus, textarea:focus-visible { outline: none; }
    svg { display: block; }

    /* Sidebar: topics and execution records are separate places. */
    #sidebar {
      flex: none;
      display: flex;
      flex-direction: column;
      width: 248px;
      min-height: 0;
      background: var(--side);
      box-shadow: inset -1px 0 0 var(--line);
      transition: margin-left 180ms var(--ease);
    }
    body.side-collapsed #sidebar { margin-left: -248px; }
    .side-top { display: flex; align-items: center; justify-content: space-between; gap: 4px; padding: 10px 8px 6px 12px; }
    .side-brand { color: var(--ink); font-size: 14px; font-weight: 600; }
    .side-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 8px 12px; }
    .side-label { margin: 14px 8px 4px; color: var(--subtle); font-size: 12px; font-weight: 500; }
    .side-list { display: flex; flex-direction: column; gap: 1px; }
    .side-item { position: relative; display: flex; align-items: center; border-radius: 8px; }
    .side-item:hover, .side-item.is-current { background: var(--wash); }
    .side-item.is-current { background: var(--wash-strong); }
    .side-item > button[data-nav]:not(.item-action) {
      flex: 1;
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      height: 38px;
      padding: 0 8px;
      border: 0;
      background: transparent;
      color: var(--ink);
      font-size: 13.5px;
      text-align: left;
    }
    .side-item > button svg { width: 16px; height: 16px; flex: none; }
    .side-item .item-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .side-item .item-time { flex: none; color: var(--subtle); font-size: 11.5px; font-variant-numeric: tabular-nums; }
    .side-item .item-executor {
      flex: none;
      max-width: 36%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--muted);
      font-size: 11.5px;
    }
    .side-item .live-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--live); animation: pulse 1.4s ease-in-out infinite; }
    /* Only a timestamp can share the archive slot. Keep status and hit targets still. */
    .side-item:has(.item-action) > button[data-nav="chat"]:not(:has(.item-time)) { padding-right: 36px; }
    .side-item .item-action {
      position: absolute;
      right: 4px;
      display: grid;
      opacity: 0;
      pointer-events: none;
      place-items: center;
      width: 26px;
      height: 26px;
      padding: 0;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--subtle);
    }
    .side-item:is(:hover, :focus-within) .item-action { opacity: 1; pointer-events: auto; }
    .side-item:has(.item-action):is(:hover, :focus-within) .item-time { visibility: hidden; }
    .queue-count, .unread-reply { flex: none; white-space: nowrap; font-size: 11.5px; }
    .queue-count { color: var(--muted); }
    .unread-reply { color: var(--live); font-weight: 500; }
    .item-pending { flex: none; color: var(--warn); font-size: 12px; }
    .side-item.is-current .item-title { font-weight: 550; }
    .side-item .item-action:hover { background: var(--wash-strong); color: var(--ink); }
    .side-item .item-action svg { width: 14px; height: 14px; }
    .side-foot { padding: 8px; box-shadow: inset 0 1px 0 var(--line); }
    .side-foot button { width: 100%; justify-content: flex-start; }
    .icon-button {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      height: 32px;
      padding: 0 8px;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--ink);
      font-size: 13.5px;
    }
    .icon-button:hover, .icon-button[aria-expanded="true"] { background: var(--wash); }
    .icon-button svg { width: 16px; height: 16px; flex: none; }
    #side-scrim { display: none; }

    /* Main column */
    .main { position: relative; flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; }
    header { flex: none; display: flex; align-items: center; gap: 4px; height: 48px; padding: 0 12px; }
    #view-title {
      min-width: 0;
      overflow: hidden;
      padding: 2px 6px;
      border-radius: 6px;
      color: var(--ink);
      font-size: 14px;
      font-weight: 500;
      text-overflow: ellipsis;
      white-space: nowrap;
      outline: none;
    }
    #view-title.is-editable { cursor: text; }
    #view-title.is-editable:hover { background: var(--wash); }
    #view-title[contenteditable="true"] { background: var(--wash); text-overflow: clip; }
    .view-actions { margin-left: auto; display: flex; gap: 4px; }
    .conversation { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
    .content { max-width: 760px; margin: 0 auto; padding: 22px 24px 24px; }
    .notice {
      margin: 0 0 16px;
      padding: 10px 14px;
      border-radius: 10px;
      background: var(--wash);
      color: var(--muted);
      font-size: 13px;
    }
    #action-feedback { margin: 0 16px 8px; overflow-wrap: anywhere; max-height: 6em; overflow-y: auto; }
    .run-origin { margin-top: -12px; align-self: flex-end; justify-content: flex-end; }
    .run-origin button { font-size: 12px; padding: 2px 6px; }
    .card[aria-busy="true"] { border-color: var(--live); }
    .notice strong { color: var(--ink); font-weight: 600; }
    #chat { display: flex; flex-direction: column; gap: 22px; }
    #chat > * { min-width: 0; }
    #chat > * + .msg.is-user { margin-top: 14px; }
    #chat[hidden], #memory[hidden] { display: none; }

    /* Empty conversation */
    .empty { display: flex; flex-direction: column; align-items: center; gap: 20px; padding: 18vh 0 0; text-align: center; }
    .empty h1 { margin: 0; color: var(--ink); font-size: 24px; font-weight: 600; letter-spacing: -0.01em; }
    .empty .suggestions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; max-width: 560px; }
    .empty button[data-act="suggest"] {
      height: auto;
      margin: 0;
      padding: 8px 14px;
      border: 0;
      border-radius: 999px;
      background: transparent;
      box-shadow: var(--shadow);
      color: var(--muted);
      font-size: 13px;
      font-weight: 400;
    }
    .empty button[data-act="suggest"]:hover:not(:disabled) { background: var(--wash); color: var(--ink); }
    .empty-note { padding: 18vh 0 0; color: var(--subtle); text-align: center; }

    /* Messages */
    .msg { position: relative; display: flex; flex-direction: column; align-items: stretch; max-width: 100%; }
    .msg.is-user { align-self: flex-end; align-items: flex-end; max-width: 78%; }
    .msg-actions { position: absolute; top: calc(100% - 2px); display: flex; gap: 2px; opacity: 0; }
    .msg.is-user .msg-actions { right: 0; }
    .msg:hover .msg-actions, .msg:focus-within .msg-actions { opacity: 1; }
    .msg-actions .quiet { padding: 0 6px; font-size: 12px; }
    #chat > .source-trail.is-plain:empty { display: none; }
    #chat > .turn-time + .msg:not(.is-user),
    #chat > .source-trail.is-plain + .msg:not(.is-user) { margin-top: -10px; }
    .turn-time { color: var(--muted); font-size: 12px; }
    .bubble { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 15px; line-height: 1.7; }
    .bubble.user {
      max-width: 100%;
      padding: 8px 16px;
      border-radius: 18px;
      background: var(--wash);
      color: var(--ink);
    }
    .bubble.agent, .bubble.system { align-self: stretch; color: var(--ink); }
    .bubble.agent.is-quiet { color: var(--subtle); font-size: 13px; }
    .bubble a, .source-text a { color: inherit; text-decoration: underline; text-decoration-color: var(--faint); text-underline-offset: 2px; }
    .bubble a:hover, .source-text a:hover { text-decoration-color: currentColor; }
    .bubble code, .source-text code { padding: 1px 5px; border-radius: 5px; background: var(--wash); font: 0.9em/1.5 var(--mono); }
    .md-code-wrap, .md-table-wrap { position: relative; display: block; margin: 6px 0; }
    .md-copy { position: absolute; top: 6px; right: 6px; padding: 0 6px; font-size: 12px; background: var(--elevated); opacity: 0; }
    .md-code-wrap:hover .md-copy, .md-table-wrap:hover .md-copy, .md-copy:focus { opacity: 1; }
    .md-code { margin: 0; padding: 10px 12px; overflow-x: auto; border-radius: 8px; background: var(--wash); font: 12.5px/1.6 var(--mono); white-space: pre; }
    .md-code code { padding: 0; background: none; font: inherit; }
    .md-heading { display: inline-block; font-weight: 600; }
    .md-table { display: block; overflow-x: auto; max-width: 100%; white-space: normal; border-collapse: collapse; margin: 6px 0; font-size: 13.5px; }
    .md-table th, .md-table td { min-width: 4em; padding: 4px 10px; text-align: left; box-shadow: inset 0 -1px 0 var(--line); }
    .md-table th { font-weight: 600; }
    .md-quote { display: inline-block; padding-left: 10px; box-shadow: inset 2px 0 0 var(--line); color: var(--muted); }
    .md-rule { display: block; height: 1px; margin: 6px 0; background: var(--line); }
    .divider { display: flex; align-items: center; gap: 12px; color: var(--subtle); font-size: 12px; }
    .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--line); }
    .note { display: block; margin-top: 4px; color: var(--subtle); font-size: 12px; white-space: normal; }
    .outgoing { align-self: flex-end; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; max-width: 78%; }
    .outgoing .bubble.user { max-width: 100%; }
    .outgoing .note { margin: 0; }
    button.retry { padding: 0; border: 0; background: transparent; color: var(--warn); font-size: 12px; }
    button.retry:hover { text-decoration: underline; }

    /* Live state of a turn */
    .activity { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: var(--subtle); font-size: 13px; white-space: normal; }
    .activity-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: currentColor; animation: pulse 1.4s ease-in-out infinite; }
    .activity.waiting .activity-dot, .activity.unresolved .activity-dot, .activity.ended .activity-dot, .activity.failed .activity-dot { animation: none; }
    .activity.waiting, .activity.unresolved, .activity.failed { color: var(--warn); }
    .activity.working, .activity.pending { color: var(--ink); }
    .activity.working .activity-dot, .activity.pending .activity-dot { color: var(--live); }
    .elapsed { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
    .activity-meta { color: var(--muted); font-size: 12px; }
    .activity-meta::before { content: "·"; margin-right: 8px; }
    .activity-stop { margin-left: 8px; padding: 0 6px; font-size: 12px; }
    @keyframes pulse { 0%, 100% { opacity: .3; } 50% { opacity: 1; } }
    @media (prefers-reduced-motion: reduce) { .activity-dot, .live-dot { animation: none; } }
    .bubble.agent:has(.activity) + .source-trail { margin-top: -12px; }

    /* Folded detail */
    details > summary { cursor: pointer; }
    .activity-fact { margin: 0; color: var(--subtle); font-size: 12px; line-height: 18px; white-space: normal; }
    .activity-progress > summary, .card-hint summary, .raw-record > summary { width: fit-content; color: var(--subtle); font-size: 12px; white-space: normal; }
    .activity-progress > summary:hover, .card-hint summary:hover, .raw-record > summary:hover { color: var(--ink); }
    .activity-fact pre, .raw-record pre { margin: 6px 0 0; max-height: 200px; overflow: auto; white-space: pre-wrap; word-break: break-word; color: var(--subtle); font: 12px/18px var(--mono); }
    .card-hint { margin-top: 8px; color: var(--subtle); font-size: 12px; line-height: 18px; white-space: normal; }

    .activity-progress:not(.source-steps) > summary {
      display: flex;
      align-items: center;
      gap: 9px;
      max-width: 100%;
      min-height: 28px;
      color: var(--muted);
      font-size: 13px;
    }
    .activity-progress > summary > span:first-child { flex: none; font-weight: 500; }
    .step-preview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .step-preview::before { content: "·"; margin-right: 9px; }
    .activity-progress:not(.source-steps) > summary::after {
      content: "";
      width: 6px;
      height: 6px;
      margin: 0 4px 0 1px;
      flex: none;
      border: solid currentColor;
      border-width: 1.5px 1.5px 0 0;
      transform: rotate(45deg);
    }
    .activity-progress[open] > summary::after { transform: rotate(135deg); }
    .step-body { margin: 6px 0 0 4px; padding-left: 14px; border-left: 2px solid var(--line); font-size: 13px; color: var(--muted); }
    .step-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 2px 30px; max-width: 590px; }
    .step-row { display: flex; justify-content: space-between; gap: 12px; max-width: 360px; line-height: 26px; overflow-wrap: anywhere; }
    .step-row span:last-child { flex: none; font-variant-numeric: tabular-nums; }
    .step-body summary { padding: 5px 0; }
    .step-body summary:hover { color: var(--ink); }
    .step-log { max-height: min(32vh, 300px); overflow: auto; overflow-wrap: anywhere; padding: 6px 10px; background: var(--side); border-radius: 8px; }
    .step-log .activity-fact, .step-log pre { color: var(--muted); }
    .step-log pre { margin: 0 0 8px; padding: 8px; background: var(--wash); }

    /* Cards */
    .bubble.card {
      align-self: stretch;
      max-width: 100%;
      padding: 16px 18px;
      border-radius: 16px;
      background: var(--elevated);
      box-shadow: var(--shadow);
    }
    .bubble.card.unresolved { box-shadow: var(--shadow), inset 2px 0 0 var(--warn); }
    .bubble.card.settled { padding: 0; background: transparent; box-shadow: none; color: var(--muted); font-size: 13px; }
    .bubble.card.settled:has(> .card-meta) { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
    .answered-choice { flex-basis: 100%; color: var(--ink); font-size: 14px; white-space: pre-wrap; }
    .answered-choice summary { color: var(--ink); }
    .answered-choice summary::marker { color: var(--muted); font-size: 11px; }
    .answered-choice dl { margin: 8px 0 0 16px; }
    .answered-choice dt { color: var(--muted); font-size: 13px; }
    .answered-choice dd { margin: 2px 0 8px; }
    .answered-choice dd:last-child { margin-bottom: 0; }
    .answered-choice span { margin-right: 10px; font-size: 12px; color: var(--muted); }
    .bubble.card.settled:has(.answered-choice) { padding-left: 12px; border-radius: 0; border-left: 2px solid var(--line); }
    .card-kicker { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; color: var(--ink); font-size: 14px; font-weight: 600; }
    .card-kicker::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--warn); }
    .bubble.card:has(.send-draft) > .card-kicker + div { font-size: 13px; color: var(--muted); }
    .draft-preview { margin-top: 12px; border-top: 1px solid var(--line); padding-top: 12px; }
    .draft-preview[open] summary { position: sticky; top: 0; background: var(--elevated); padding: 6px 0; }
    .draft-preview[open] .send-draft { margin-top: 0; }
    .draft-preview summary { list-style: none; font-size: 13px; color: var(--muted); }
    .draft-preview summary:hover { color: var(--ink); }
    .draft-preview[open] :is(.draft-excerpt, .show-draft), .draft-preview:not([open]) .hide-draft { display: none; }
    .draft-excerpt { display: -webkit-box; -webkit-line-clamp: 5; -webkit-box-orient: vertical; overflow: hidden; margin-bottom: 8px; color: var(--ink); font-size: 14px; line-height: 1.75; }
    .show-draft::after, .hide-draft::after { content: ""; display: inline-block; margin: 0 0 3px 8px; width: 6px; height: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); }
    .hide-draft::after { transform: rotate(225deg); margin-bottom: 0; }
    .bubble.card:has(.send-draft) .card-actions { justify-content: flex-end; margin-top: 8px; }
    .card-title { color: var(--ink); font-weight: 600; }
    .card-meta { color: var(--subtle); font-size: 13px; }
    .bubble.card.settled .card-meta { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; }
    .bubble.card.settled .card-meta::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: 0.6; }
    .card-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 12px; white-space: normal; }
    .card:has([data-question]) .card-actions { justify-content: flex-end; margin-top: 14px; }
    .answer-hint { margin-right: auto; color: var(--muted); font-size: 12px; }
    .card [data-act="answer"]:disabled { background: var(--wash-strong); color: var(--muted); opacity: 1; }
    .card .note { color: var(--warn); }
    .card [data-question] > div:first-child { margin-bottom: 6px; color: var(--ink); font-weight: 500; }
    .card label { display: flex; align-items: center; gap: 10px; margin: 4px 0 0; padding: 8px 10px; border-radius: 10px; box-shadow: inset 0 0 0 1px var(--line); white-space: normal; cursor: pointer; }
    .card label:hover { background: var(--wash); }
    .card label:has(input:checked) { background: var(--wash); box-shadow: inset 0 0 0 1.5px var(--ink); }
    .card label input { accent-color: var(--accent); margin: 0; }
    .card input[data-custom] { display: block; width: 100%; margin-top: 8px; padding: 9px 12px; border: 0; border-radius: 10px; background: var(--wash); }
    .card input[data-custom]:focus { outline: none; box-shadow: inset 0 0 0 1.5px var(--ink); }
    .card [data-question] + [data-question] { margin-top: 14px; }
    .send-draft { margin: 10px 0 0; padding: 0; font-size: 14px; color: var(--ink); white-space: pre-wrap; overflow-wrap: anywhere; }

    /* Buttons */
    button.quiet { padding: 4px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--muted); font-size: 13px; }
    button.quiet:hover:not(:disabled) { background: var(--wash); color: var(--ink); }
    button:where(:not(.quiet, #send, .retry, .icon-button, .item-action, [data-nav])) {
      height: 30px;
      margin: 12px 6px 0 0;
      padding: 0 14px;
      border: 0;
      border-radius: 999px;
      background: var(--accent);
      color: var(--bg);
      font-size: 13px;
      font-weight: 500;
    }
    .card-actions button:not(.quiet) { margin: 0; }
    button.outline { background: transparent; color: var(--ink); box-shadow: inset 0 0 0 1px var(--line); }
    button.outline:hover:not(:disabled) { background: var(--wash); }

    /* Background tasks of this conversation */
    .task { align-self: flex-start; display: inline-flex; align-items: center; gap: 8px; padding: 3px 10px; border-radius: 999px; background: var(--wash); color: var(--subtle); font-size: 12px; }
    .task button.quiet { padding: 0; color: var(--ink); font-size: 12px; }
    .task button.quiet:hover { background: transparent; text-decoration: underline; }

    /* Execution records: a source session the executor ran on its own */
    .source-trail { display: flex; flex-direction: column; gap: 6px; padding: 8px 12px; border-radius: 10px; box-shadow: var(--shadow); white-space: normal; }
    .source-trail.is-plain { padding: 0; border-radius: 0; box-shadow: none; gap: 2px; }
    .source-label { color: var(--subtle); font-size: 12px; line-height: 18px; }
    .source-body { max-height: 240px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 22px; }
    .source-trail .source-body + .source-body,
    .source-trail .activity-fact + .source-body,
    .source-trail .source-body + .activity-fact { padding-top: 6px; box-shadow: inset 0 1px 0 var(--line); }
    .source-trail .source-open { align-self: flex-start; margin: 2px 0 0; padding: 0; }
    .source-trail.source-section { gap: 12px; padding: 0; border-radius: 0; box-shadow: none; }
    .source-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding-bottom: 10px; box-shadow: inset 0 -1px 0 var(--line); }
    .source-head .source-label { color: var(--ink); font-size: 14px; font-weight: 600; }
    .source-hint { color: var(--subtle); font-size: 12px; line-height: 18px; }
    .source-head .source-open { flex: none; margin: 0; padding: 4px 8px; font-size: 12px; }
    .source-timeline { display: flex; flex-direction: column; gap: 2px; margin-left: 3px; padding-left: 16px; box-shadow: inset 1px 0 0 var(--line); }
    .source-run { position: relative; min-width: 0; }
    .run-head { display: flex; align-items: flex-start; gap: 8px; margin: 0 -10px; padding: 8px 10px; border-radius: 8px; list-style: none; cursor: pointer; }
    .run-head::-webkit-details-marker { display: none; }
    .run-head::after { content: ""; flex: none; width: 12px; height: 12px; margin-top: 4px; background: var(--chevron) center / 12px 12px no-repeat; transform: rotate(-90deg); transition: transform 150ms var(--ease); }
    .source-run[open] > .run-head::after { transform: none; }
    .run-head:hover { background: var(--wash); }
    .run-dot { position: absolute; left: -20px; top: 14px; width: 7px; height: 7px; border-radius: 50%; background: var(--bg); box-shadow: inset 0 0 0 1.5px var(--faint); }
    .source-run.is-done .run-dot { background: var(--subtle); box-shadow: none; }
    .source-run.is-open .run-dot { background: var(--live); box-shadow: none; }
    .source-run.is-ended .run-dot { background: var(--bg); box-shadow: inset 0 0 0 1.5px var(--faint); }
    .run-main { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
    .run-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .run-title { min-width: 0; overflow: hidden; font-size: 14px; font-weight: 500; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
    .source-time { flex: none; margin-left: auto; color: var(--subtle); font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; }
    .run-meta { color: var(--subtle); font-size: 12px; line-height: 18px; }
    .run-preview { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin-top: 2px; color: var(--muted); font-size: 13px; line-height: 20px; }
    .source-run[open] .run-preview { display: none; }
    .trigger-icon { flex: none; width: 14px; height: 14px; background: var(--subtle); -webkit-mask: var(--clock) center / 14px 14px no-repeat; mask: var(--clock) center / 14px 14px no-repeat; }
    .run-body { display: flex; flex-direction: column; gap: 10px; padding: 4px 0 14px; }
    .source-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 15px; line-height: 1.7; }
    .source-title { display: inline-block; font-weight: 600; }
    .reply-actions { display: flex; gap: 4px; margin: 2px 0 0 -10px; }
    .reply-actions button.quiet { padding: 2px 10px; font-size: 12px; }
    .source-reply .raw-record { margin-top: 4px; }
    .source-quote .source-text { padding-left: 10px; box-shadow: inset 2px 0 0 var(--line); color: var(--muted); }
    .run-empty { color: var(--subtle); font-size: 13px; line-height: 20px; }
    .source-steps > summary { font-size: 12px; }
    .activity-fact.is-hidden-count { margin-top: 4px; }

    /* Memory */
    #memory { display: flex; flex-direction: column; gap: 14px; margin: 0 0 20px; }
    #memory-mode, .learned-row input { font: inherit; font-size: 13px; color: var(--ink); background: var(--wash); border: 1px solid var(--line); padding: 6px 8px; border-radius: 7px; }
    #learned-list { color: var(--muted); font-size: 13px; }
    #learned-list h3 { font-size: 12px; margin: 12px 0 4px; }
    .learned-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 9px 0; overflow-wrap: anywhere; color: var(--ink); }
    .learned-row > span, .learned-row input { flex: 1 1 200px; min-width: 0; }
    .learned-row .memory-tools { flex-wrap: wrap; }
    .learned-row .memory-hint { flex-basis: 100%; }
    .memory-lead { margin: 0; color: var(--muted); font-size: 13px; line-height: 1.6; }
    .memory-layer { margin: 4px 0 0; color: var(--subtle); font-size: 12px; font-weight: 600; letter-spacing: 0.04em; }
    .memory-field { display: flex; flex-direction: column; gap: 4px; }
    .memory-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
    .memory-name { color: var(--ink); font-size: 14px; font-weight: 600; }
    .memory-hint { margin-bottom: 4px; color: var(--subtle); font-size: 12px; }
    .memory-count { color: var(--faint); font-size: 11.5px; font-variant-numeric: tabular-nums; }
    .memory-count.is-over { color: var(--warn); }
    .memory-preview > summary { width: fit-content; color: var(--subtle); font-size: 12px; cursor: pointer; }
    .memory-preview > summary:hover { color: var(--ink); }
    #memory-prompt { display: flex; flex-direction: column; gap: 6px; max-height: 420px; margin: 8px 0 0; overflow: auto; }
    .prompt-section { padding: 8px 12px 10px; border-left: 2px solid var(--wash-strong); border-radius: 0 10px 10px 0; background: var(--wash); }
    .prompt-section[data-source="user"] { border-left-color: var(--accent); }
    .prompt-section pre { margin: 4px 0 0; color: var(--muted); font: 12px/1.6 var(--mono); white-space: pre-wrap; word-break: break-word; }
    .prompt-section[data-source="user"] pre { color: var(--ink); }
    .prompt-source { padding: 0; border: 0; background: none; color: var(--faint); font: 11px/1.4 var(--font); }
    button.prompt-source { color: var(--subtle); cursor: pointer; }
    button.prompt-source:hover { color: var(--ink); text-decoration: underline; }
    .memory-tools { display: flex; align-items: baseline; gap: 10px; }
    .memory-link { padding: 0; border: 0; background: none; color: var(--subtle); font: 12px/1.4 var(--font); cursor: pointer; }
    .memory-link:hover:not(:disabled) { color: var(--ink); text-decoration: underline; }
    .memory-link:disabled { color: var(--faint); cursor: default; }
    .memory-recent { display: flex; flex-direction: column; gap: 6px; }
    .memory-recent[hidden] { display: none; }
    .memory-recent ul { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
    .memory-recent li { display: flex; align-items: baseline; gap: 10px; padding: 6px 10px; border-radius: 8px; background: var(--wash); font-size: 13px; }
    .memory-recent-kind { flex: none; color: var(--subtle); font-size: 12px; }
    .memory-recent-line { flex: 1; min-width: 0; color: var(--ink); overflow-wrap: anywhere; }
    .memory-actions { position: sticky; bottom: 0; padding: 10px 0; background: var(--bg); }
    .memory-field textarea {
      width: 100%;
      min-height: 96px;
      padding: 10px 12px;
      border: 0;
      border-radius: 12px;
      background: var(--elevated);
      box-shadow: var(--shadow);
      color: var(--ink);
      font: 14px/1.6 var(--font);
      resize: vertical;
    }
    .memory-field textarea:focus { outline: none; box-shadow: var(--shadow-pop); }
    .memory-field textarea::placeholder { color: var(--faint); }
    .memory-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
    .memory-actions button.quiet:disabled { background: transparent; color: var(--faint); }
    .memory-actions .note { margin-right: auto; }
    .memory-actions button { height: 32px; padding: 0 12px; border: 0; border-radius: 8px; background: var(--accent); color: var(--bg); }
    .memory-actions button.quiet { background: transparent; color: var(--ink); }
    .memory-actions button:disabled { background: var(--wash-strong); color: var(--faint); }

    /* Composer */
    .composer-wrap { position: relative; flex: none; padding: 0 24px 16px; }
    #jump-latest {
      position: absolute;
      left: 50%;
      bottom: calc(100% + 8px);
      display: grid;
      place-items: center;
      width: 32px;
      height: 32px;
      padding: 0;
      border-radius: 999px;
      background: var(--elevated);
      box-shadow: var(--shadow-pop);
      color: var(--ink);
      transform: translateX(-50%);
    }
    #jump-latest[data-label] { display: flex; align-items: center; gap: 5px; width: auto; padding: 0 12px; font-size: 12px; }
    #jump-latest[data-label]::before { content: attr(data-label); }
    #jump-latest[hidden] { display: none; }
    #chat > .msg.is-user + .msg.is-user { margin-top: -6px; }
    .earlier summary { width: fit-content; font-size: 13px; color: var(--muted); white-space: normal; }
    .earlier summary:hover { color: var(--ink); }
    .earlier-reply { margin: 10px 0 0 4px; padding-left: 14px; border-left: 2px solid var(--line); }
    .earlier-reply + .earlier-reply { margin-top: 18px; }
    #jump-latest:hover { background: var(--elevated); }
    #jump-latest svg { width: 14px; height: 14px; }
    #composer {
      display: grid;
      gap: 4px;
      max-width: 712px;
      margin: 0 auto;
      padding: 10px 10px 8px 16px;
      border-radius: 22px;
      background: var(--elevated);
      box-shadow: var(--shadow-pop);
      cursor: text;
    }
    #draft { display: block; width: 100%; min-height: 24px; max-height: 200px; padding: 4px 0; border: 0; resize: none; background: transparent; font-size: 15px; line-height: 24px; }
    #draft::placeholder { color: var(--faint); }
    .composer-bottom { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 32px; }
    .composer-tools { display: flex; align-items: center; gap: 4px; min-width: 0; margin-left: -8px; }
    .composer-tools .note { display: inline; margin: 0 0 0 8px; }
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
      color: var(--muted);
      font-size: 13px;
      cursor: pointer;
    }
    #executor:hover, #executor:focus { background-color: var(--wash); color: var(--ink); outline: none; }
    #schedule-scope { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: var(--wash); color: var(--ink); font-size: 12px; }
    #send { display: grid; place-items: center; width: 32px; height: 32px; flex: none; padding: 0; border: 0; border-radius: 999px; background: var(--accent); color: var(--bg); }
    #send svg { width: 16px; height: 16px; }
    #send:active:not(:disabled) { transform: scale(0.94); }
    #send:disabled { background: var(--wash-strong); color: var(--faint); opacity: 1; }

    @media (max-width: 760px) {
      #sidebar { position: absolute; z-index: 20; top: 0; bottom: 0; left: 0; margin-left: -248px; box-shadow: var(--shadow-pop); }
      body.side-open #sidebar { margin-left: 0; }
      body.side-open #side-scrim { display: block; position: absolute; inset: 0; z-index: 10; background: #0000002e; }
      .content { padding: 8px 16px 20px; }
      .composer-wrap { padding: 0 12px 12px; }
      .msg.is-user, .outgoing { max-width: 90%; }
      .msg-actions, .md-copy { opacity: 1; }
      #executor { max-width: 120px; }
    }
`;
