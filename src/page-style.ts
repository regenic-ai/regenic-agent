/** Chat page styles. Markup and behavior stay in page.ts. */
export const AGENT_PAGE_CSS = `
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
      --clock: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='6.2' fill='none' stroke='black' stroke-width='1.4'/><path d='M8 4.8V8l2.2 1.4' fill='none' stroke='black' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/></svg>");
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
    .source-trail.source-section { gap: 12px; padding: 0; border-radius: 0; box-shadow: none; }
    .source-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding-bottom: 10px; box-shadow: inset 0 -1px 0 var(--line-8); }
    .source-head .source-label { color: var(--muted); font-weight: 500; }
    .source-hint { color: var(--subtle); font-size: 12px; line-height: 18px; }
    .source-head .source-open { flex: none; margin: 0; padding: 4px 8px; font-size: 12px; }
    .source-timeline { display: flex; flex-direction: column; gap: 2px; margin-left: 3px; padding-left: 16px; box-shadow: inset 1px 0 0 var(--line-8); }
    .source-run { position: relative; min-width: 0; }
    .run-head { display: flex; align-items: flex-start; gap: 8px; margin: 0 -10px; padding: 8px 10px; border-radius: 10px; list-style: none; cursor: pointer; }
    .run-head::-webkit-details-marker { display: none; }
    .run-head::after { content: ""; flex: none; width: 12px; height: 12px; margin-top: 4px; background: var(--chevron) center / 12px 12px no-repeat; transform: rotate(-90deg); transition: transform 150ms var(--ease); }
    .source-run[open] > .run-head::after { transform: none; }
    .run-head:hover { background: var(--wash-6); }
    .run-dot { position: absolute; left: -20px; top: 14px; width: 7px; height: 7px; border-radius: 50%; background: var(--chrome); box-shadow: inset 0 0 0 1.5px var(--ink-40); }
    .source-run.is-done .run-dot { background: var(--ink-56); box-shadow: none; }
    .source-run.is-missing .run-dot { box-shadow: inset 0 0 0 1.5px var(--orange); }
    .source-run.is-running .run-dot { background: var(--user); box-shadow: none; animation: activity-pulse 1.4s ease-in-out infinite; }
    .run-main { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
    .run-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .run-title { min-width: 0; overflow: hidden; color: var(--text); font-size: 14px; font-weight: 600; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
    .source-time { flex: none; margin-left: auto; color: var(--subtle); font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; }
    .run-meta { color: var(--subtle); font-size: 12px; line-height: 18px; }
    .source-run.is-missing .run-meta { color: var(--orange); }
    .source-run.is-running .run-meta { color: var(--user); }
    .run-preview { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin-top: 2px; color: var(--muted); font-size: 13px; line-height: 20px; }
    .source-run[open] .run-preview { display: none; }
    .trigger-icon { flex: none; width: 14px; height: 14px; background: var(--subtle); -webkit-mask: var(--clock) center / 14px 14px no-repeat; mask: var(--clock) center / 14px 14px no-repeat; }
    .run-body { display: flex; flex-direction: column; gap: 10px; padding: 4px 0 14px; }
    .source-text { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text); font-size: 14px; line-height: 22px; }
    .source-text a { color: var(--user); text-decoration: none; }
    .source-text a:hover { text-decoration: underline; }
    .source-title { display: inline-block; font-weight: 600; }
    .reply-actions { display: flex; gap: 4px; margin: 4px 0 0 -8px; }
    .reply-actions button.quiet { padding: 2px 8px; font-size: 12px; }
    .source-reply .raw-record { margin-top: 4px; }
    .source-quote .source-text { padding-left: 10px; box-shadow: inset 2px 0 0 var(--line-8); color: var(--muted); }
    .run-empty { color: var(--subtle); font-size: 13px; line-height: 20px; }
    .source-steps > summary { font-size: 12px; }
    .activity-fact.is-hidden-count { margin-top: 4px; color: var(--subtle); }
    .composer-wrap { position: relative; }
    #jump-latest { position: absolute; left: 50%; bottom: calc(100% + 8px); display: inline-flex; align-items: center; gap: 4px; padding: 6px 12px; border-radius: 999px; background: var(--elevated); box-shadow: var(--shadow-pop); color: var(--text); font-size: 12px; font-weight: 500; transform: translateX(-50%); }
    #jump-latest:hover { background: var(--elevated); color: var(--text); }
    #jump-latest svg { width: 12px; height: 12px; }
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
`;
