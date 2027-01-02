# Regenic Agent architecture

[Overview](../README.md) · [简体中文](ARCHITECTURE.zh-CN.md) · [Collaboration tasks](GROUP_TASKS.zh-CN.md) · [Orchestration v3](ORCHESTRATION_V3.zh-CN.md) · [Schedule tools proposal](SCHEDULE_TOOLS.md)

A run can finish before its answer arrives. The app tracks execution, the messages it has read, and what the user can see separately. If an executor finishes with an empty summary, the app can show a pending result and later display the answer without starting the task again.

Collaboration message logs and publishing live in the orchestration module; usage is in the [collaboration task notes](GROUP_TASKS.zh-CN.md). External sends go through the core `OutboxPort`. The core dispatch chain and observation chain keep their existing structure.

## 1. Component boundaries

```mermaid
flowchart TB
  UI["Desktop page · page.ts"] -->|"Post a message or read state"| API["Local HTTP server · server.ts"]
  API --> A["PersonalAgent · agent.ts"]
  A --> C["CommandService · command-service.ts"]
  A --> L["ConversationLoop · conversation-loop.ts"]
  A --> R["ReceiptReconciler · receipt-reconciler.ts"]
  L --> Disp["CommandDispatcher · command-dispatcher.ts"]
  R --> Disp
  Disp --> X["ExecutionRuntime · execution-runtime.ts"]
  X --> K["Kernel client · kernel.ts"]
  L --> W["CommandCommitter · command-commit.ts"]
  R --> W
  W --> DB
  K <-->|"HTTP and SSE"| Core["Regenic core"]
  Core <--> E["Executor connector"]
  A --> G["Orchestration module · orchestration/index.ts"]
  G -->|"OrchestrationHost and OutboxPort"| A
  A --> S["Read selection · conversation-sync.ts"]
  A --> P["MessageProjector · message-projector.ts"]
  P --> D["Entry identity and display · projection.ts"]
  P --> T["Reply parsing · protocol.ts"]
  A --> T
  A --> DB[("Local SQLite · store.ts")]
  P --> DB
```

The desktop page posts to `/api/messages` and reads `/api/state`. The [server](../src/server.ts) only routes requests. The process listens first; the [lifecycle](../src/lifecycle.ts) then opens the store, runs startup recovery and the first poll. The host treats `/health` as a liveness check and waits only a few seconds, so `/health` returns 200 from the moment the port is open, with the current phase: `starting`, `ready` or `failed`. Until recovery finishes, other `/api/*` routes return 503 with `Retry-After`, and the page shows 助手正在启动…. A failed start closes that agent and reopens it with backoff instead of exiting. Once ready, the lifecycle polls the [agent](../src/agent.ts) every two seconds by default, even while the page is closed if the app process is running. The [kernel client](../src/kernel.ts) owns the connection to Regenic. The page never needs to open an executor session.

[Conversation sync](../src/conversation-sync.ts) selects runs to read. The agent still drives pagination, retries and persistence. The [projector](../src/message-projector.ts) updates local entries. Replaying sealed results must never send a message, create a task or write a memory.

Collaboration advances on its own orchestration loop. The [orchestration module](../src/orchestration/index.ts) stores `flow_messages`, and the group card and work center project that log. Outbound messages to a conversation go through `AnswerPort`. Outbound messages to an external address go through the core `OutboxPort`, and the [kernel client](../src/kernel.ts) calls `GET /v1/me/addresses`, `POST /v1/me/addresses/messages`, and `GET /v1/me/addresses/messages/:client_request_id`. The orchestration loop only decides when to send.

## 2. Messages, events and evidence

```mermaid
flowchart TD
  C["Core"] --> M["Source message"]
  C --> A["Activity event"]
  C --> R["Run item"]
  C --> W["run.updated"]
  W -->|"Wake reader"| Q["Read items after cursor"]
  Q --> R
  M --> B{"Request matches in this thread?"}
  B -->|Yes| V["Bound answer or folded record"]
  B -->|No| U["Unbound source"]
  U -->|"Binding arrives"| B
  A --> P["Progress and activity details"]
  R -->|"Source binding"| B
  R -->|"Result with one cited event"| V
  C -->|"Run snapshot with questions"| H["Question card"]
```

A source message carries content. Activity describes work. An SSE event wakes the reader. These have different effects even when they refer to one run. [Entry projection](../src/projection.ts) keeps association, entry kind, delivery and display separate.

| Identity | Purpose |
| --- | --- |
| `run_id` and item `seq` | Resume one execution log after the stored cursor. |
| Source thread and `request_id` | Match a turn within a reused session. Leave uncertain ownership visible in the source section. |
| Source event ID | Use `b-src-…` for a message and `b-act-…` for an activity. Identical text can come from separate events. |
| `evidence_event_ids` | Exactly one distinct ID can link a result to a source bubble. Multiple IDs do not identify one primary message. |

The [text protocol](../src/protocol.ts) still interprets directives in executor replies. A bound `SAY` supplies visible text, `NOTE` can be folded, and `QUIET` contributes no answer. An operation in the source record does not prove it succeeded. Use request identity for ownership and execution receipts for outcomes.

Display and live execution share one line classification. Indent is measured in columns, and a tab advances to the next multiple of four. A directive or a fence marker starts before column 4, outside a fence and outside a quote. Four columns, including one space followed by a tab, or a fence marker indented by four or more columns, stay in the body and do not open or close a fence. A keyword written that way stays text: it does not write memory, open a task, or send a message. Runs saved before this rule keep the previous parser, so their action indexes stay stable.

## 3. Late answers and reconnects

```mermaid
sequenceDiagram
  participant K as Core
  participant C as Kernel client
  participant A as Agent
  participant S as Local store
  A->>S: Save completed run and item cursor
  C->>K: GET /v1/me/events
  alt Update received
    K-->>C: run.updated with run_id
    A->>C: Collect pending IDs on poll
    C-->>A: Runs to wake
  else Missed notice or unavailable stream
    A->>S: Read rotating scan position and unfinished reads
  end
  loop Each selected run
    A->>C: Read after saved sequence
    C->>K: GET /v1/me/runs/{id}/items?after=N
    K-->>C: Items and cursor
    C-->>A: Page
    A->>S: Persist cursor and result plan, project replies
  end
  opt Page budget reached or read failed
    A->>S: Save follow-up for a later poll
  end
```

Empty-result recovery, event wakes, unfinished pages, failed reads, and the quiet rotation are **one selection**. It covers live runs, completed applied front runs, and background task runs that already have a delivery target (`origin_bubble_id`). Each poll reads a run at one cursor at most once. It takes every notified run, every run still mid-page (`item_more`) or waiting to retry (`item_retry`), every live run that has never been read, every terminal run that is not applied yet, then up to four other open cursors. That limit applies to the extra scan only. Status snapshots use the same wake, first-seen, apply, and quiet budget. A send waits dispatch of that turn, and the receipt check when that turn is still unconfirmed. It does not refresh every other running session. A selected run can read 20 pages of up to 100 items per pass. A full page at the pass limit sets `item_more`. A failure sets `item_retry`. The next pass can continue without another event.

A sealed front run that still has no session refreshes its snapshot on the first later poll that selects it. After that check, a quiet poll does not request the snapshot again. A cursor with nothing new is not re-read for every historical run in the same poll.

Transient stream errors trigger reconnects with backoff. Unsupported endpoints use polling. After restart, saved cursors and follow-up flags survive, while in-memory SSE notices do not. A quiet poll says nothing about future arrivals.

## 4. Message revisions and replay

```mermaid
flowchart TD
  R["Result with summary"] --> I{"Single cited identity?"}
  I -->|No| F["Unlinked reply fallback"]
  I -->|Yes| N{"New ID or higher revision?"}
  N -->|No| X["Keep current version"]
  N -->|Yes| H["Retain highest revision"]
  H --> P{"Visible paragraphs?"}
  P -->|Yes| V["Replace all paragraphs for this ID"]
  P -->|No| Z["Remove paragraphs and keep revision"]
  F --> D["Save result plan"]
  V --> D
  Z --> D
  D --> B["Update conversation bubbles"]
```

For example, revision 2 replaces both paragraphs of revision 1. A revision 3 with only `QUIET` hides them. Replaying revision 1 must not restore them. The [projector](../src/message-projector.ts) records the highest seen revision even when no paragraph remains.

**Compatibility limit.** Revision ordering requires the producer to supply a comparable `revision`. Missing versions default to zero. A producer sending only a summary and evidence IDs cannot express a later edit through this field. Unlinked replies also lack a stable source identity.

## 5. Background work and proactive delivery

Solid arrows are what the assistant does now. Dashed arrows still wait on the kernel for the next trigger, or on a reminder preference from the user.

```mermaid
flowchart TD
  U["User request"] --> T["Task with origin_bubble_id"]
  T --> R["Background run"]
  R --> Q{"Needs user input?"}
  Q -->|Yes| C["Question card"]
  C -->|"Answer"| R
  Q -->|No| Cur{"Current run?"}
  Cur -->|No| Hist["Earlier round adds text only"]
  Cur -->|Yes| S{"Result face"}
  S -->|Visible| P["已完成, keep that answer"]
  S -->|Quiet| NQ["无新内容"]
  S -->|Missing| Y["正在同步结果 on the same cursor"]
  P --> Keep["An uncited quiet does not hide it"]
  NQ --> Back["A later cited answer returns to 已完成"]
  U -.-> G["Core producer still pending integration"]
  G -.-> F["Each trigger brings its own run"]
  F --> D["Merge every fact before showing"]
  D --> Up{"Feed status"}
  Up -->|More pages| D
  Up -->|Failed, invalid, or restarted probe| KeepC["Keep the cursor and retry"]
  Up -->|Valid empty page| St{"Notify still effective?"}
  St -->|No| N["Cancel or quiet stays unshown"]
  St -->|Yes| Tgt{"Destination known?"}
  Tgt -->|No| Hold["Saved, not shown here"]
  Tgt -->|Yes| B["Show once in that conversation"]
  B --> Req{"Original request unique?"}
  Req -->|Yes| Quote["Cite that request"]
  Req -->|No| Plain["Show the report without a guessed request"]
  N -.-> L["Reminder preference is still unwired"]
```

A task can finish while the user is discussing something else. When the run has ended and the answer is not stored yet, the task shows 正在同步结果 and stays on that run's item cursor. The task line follows the result face of the run currently stored on the task: a visible answer is 已完成, explicit quiet is 无新内容, and no result yet stays 正在同步结果. An earlier round can still add its text, including after a restart or a later quiet poll, but it does not change that line or remove the stop control while a newer round is running. A later cited answer is projected once, with the task id and the original request, including after quiet or a missed notice. An uncited `QUIET` does not remove that answer or move the task back to 无新内容. A newer revision that withdraws the cited text does. Neither state starts another run. A confirmation that a daily report was scheduled covers only the setup turn.

The assistant consumes a structured delivery from the kernel. Each fact has a deduplication key, that trigger's own run ID, a destination conversation, and text or nothing. Those are separate from the original request. Facts on the current page are saved before any of them is shown, and a later page in the same catch-up can still cancel or quiet a report. The feed is caught up only after a valid empty page, and that judgment is separate from whether the endpoint exists. A failed page, a 200 body that is not a delivery page, or the first failure after a restart keeps the saved facts and the cursor. The next poll reads the same cursor. One failure does not retire a feed that already has progress, and it does not show the pending report. A body counts as caught up only when `deliveries` is an array and that array is empty. A page that mixes a valid record with one that cannot be read does not move the cursor. Until catch-up is confirmed, nothing new is shown. The destination is confirmed on its own: a known local message or a source thread already stored for a run. A saved request binding cannot make an unknown destination deliverable. It is cited only when that message belongs to the confirmed destination. If that destination message is the daily-research command, the report quotes that command; otherwise it quotes the saved task title. A message id is the original request. A thread with one run uses that run's request. A thread with several runs is shown without picking one of them. An unknown destination stays unshown. After a cancel or an empty body, a replay of the old notify does not show it. A fact that arrives while the app is closed is picked up on the next start.

**Agent consumer is implemented. The core producer is still pending integration.** The pinned core does not serve `GET /v1/me/schedule-deliveries`. Without that fact, the assistant does not promise a later report. A reminder preference from the user is not wired to this record yet. A live trigger, offline cancel, restart catch-up, destination check, and deduplication against that producer are not verified here.

## 6. Commands, execution and recovery

A user message is stored as a durable command before any kernel write. `CommandService` freezes daily intent, confirmation ownership, and the independent try-run command. The scheduler only chooses the next command to dispatch. The dispatcher claims that command and hands the frozen attempt to the execution runtime. The runtime owns the real kernel call, deduplicates it by request key, and binds the HTTP request to an abort signal. A wait timeout ends that wait; the in-flight request stays owned until it finishes. Receipt checks run separately, replay the original request through the dispatcher when the receipt is missing, and submit the result to `CommandCommitter`. One check advances backoff once. `CommandCommitter` is the only writer of attempt, command, and turn execution state.

Dispatch, run observation, receipt reconciliation, and schedule delivery are four independently wakeable loops. They share the execution runtime and the result committer. A loop does not hold the agent gate while it waits for the network. If the committer is already on the current gate, it writes in that turn instead of queueing behind itself. Observation reads and delivery reads use separate reserved slots, so a hung run read cannot take the delivery budget. Each live run is a separate observe-and-commit unit: a snapshot, item page, or failure is submitted as soon as that run's read returns. The observe loop only schedules those reads. A hung run or a hung answer receipt does not keep the other runs from the next observe cycle or from showing their answers. Sealed item catch-up is scheduled the same way. Try-run commands freeze `origin_bubble_id` at claim time. Live, late, and recovery receipts close that original turn in the same transaction as the try-run attempt. A later input that is waiting for an earlier unconfirmed receipt stays queued for the running turn. It is not marked as waiting for the next turn. After observation reopens a missing accepted start, that original attempt is checked in the same poll. An attempt created by this poll's dispatch stays out of that check.

| Command | Claim | Kernel call | Accepted | Unknown |
| --- | --- | --- | --- | --- |
| start / continue | persist attempt, turn running | `POST /v1/me/runs` with the original `client_request_id` | turn running, command accepted | reconciling, replay the same request |
| steer | persist attempt, turn held | `POST` input, then `GET` input by request id | turn done | checking, replay the same input id |
| daily | persist frozen flow | ensure or retarget the saved flow | config saved | reconciling, replay the same flow |
| daily-try | persist try command | try the saved flow with the original command id | origin turn done | reconciling, replay the same try |

A daily-task confirmation is stored per conversation with a `choice_id`, the original command, the conversation executor, the saved task executor, the frozen parameters, and the confirmed delivery address, including an explicit empty address. It opens a question card bound to that task. Confirmation reads that record. A typed confirmation phrase is used only when that conversation has one open confirmation. The card states the time zone, and says so when the existing task is paused. A paused task still counts as an existing similar task, so the assistant does not create another one. A task whose delivery address was cleared still counts as that existing task. The card is the only confirmation text for that step. After a conflict, the new card is still the only explanation, and it states the time zone. It names the current destination with a local request when that message is present, as this conversation when the report already arrives here, or as another conversation.

Saving the schedule and the immediate try-run are separate steps. Config confirmation, the saved flow id, the try-run command, and the visible reply commit in one transaction. The dispatcher then runs the try-run. A claimed try-run keeps the `daily-try` operation. Restart recovers only the unconfirmed step. A try-run whose remote result is unknown, including a network failure, stays in reconciliation and is not recorded as a finished failure. Retarget freezes the original delivery address, including an explicit empty address, reads again immediately before the write, and patches only that address so the core can reject a mismatched update without rewriting the rest of the task. The saved task keeps its executor. The stored address is `app_id`, `session_id`, and `request_id`. A missing `request_id` stays empty and is not filled from `session_id`. Success depends on the task identity and the frozen target address from this attempt; a paused task is reported separately, including when recovery finds the destination already saved. If the core has no field-level retarget API, the command ends and asks for an upgrade. A network interruption during retarget stays in reconciliation and is shown as a retarget still in progress. A missing task after that write is a changed task, not an unsupported core. Recovery first checks whether the target address is already in place: a matching target is success, the original address continues the same request, and a change from another operation stops automatic retry. That retarget command ends as rejected, not as config saved, and it does not offer retry. The assistant then reads the current address, and in one transaction ends the old command, expires the old confirmation, and opens a new confirmation that shows the current destination and the proposed destination. The next confirmation submits with that refreshed address. If that read fails, the command stays in reconciliation. A missing task is a changed task. Another confirmation card on the same conversation stays answerable.

On open, the store repairs try-run records that an earlier writer claimed as `daily`. Complete evidence rewrites the command and attempt to `daily-try` and keeps the original request key. Incomplete evidence is isolated for verification and is not guessed into a new execution.

Interactive calls and background receipt queries use separate concurrency budgets. A full background budget does not take the interactive slot needed for a new start.

## Verification

Run `npm test` and `npm run typecheck`. The [command lifecycle tests](../test/command-lifecycle.test.cjs) cover a daily confirmation staying on its original conversation, two confirmation cards on one conversation, retarget recovery after a lost receipt, a third-party address conflict, restart after config save while try-run is pending, a crash between config save and try-run enqueue, and another conversation starting while a slow start, a hung run read, or a hung item read is still open. The [execution runtime test](../test/execution-runtime.test.cjs) keeps an interactive start available when background queries fill their budget. The [architecture boundary test](../test/architecture.test.cjs) checks that the agent does not write to the kernel except through the execution runtime, that execution-state writes stay in the committer, and that the orchestration module sends to external addresses only through the core outbox. The [publisher tests](../test/publisher.test.cjs) cover retrying a failed send on its own with the same message id. The [architecture acceptance test](../test/architecture-acceptance.test.cjs) starts 100 sessions on one assistant, keeps 100 ready chains moving when some reads hang and some executors stay offline, recovers a crash after claim and after accept, opens an old database without command tables, and aborts a kernel HTTP call from the runtime. The [agent tests](../test/agent.test.cjs) cover a quiet event stream, page continuation, revisions, task attribution, an indented example that stays text, mixed indent and an indented fence closer, a late background answer, a late quiet result, a cited answer that follows quiet, an older task round that does not finish the current one, one read of each sealed cursor per poll, and a scheduled delivery caught up after close, repeated once, cancelled on the same page or a later page, kept quiet, held until its destination is known, shown without guessing among several requests on one thread, held when a later page fails, kept hidden when the feed fails after a restart, or kept hidden when a 200 body is not a valid page. The same tests also cover collaboration address labels on the plan card, an external send, a checking receipt, a failed receipt lookup that stays checking, rejection of structured content, redelivery after the user rejects the final answer, delivery after the chosen address leaves the directory snapshot, a current-directory check before a new proposal, keeping the last directory after a failed read, and showing a newly started step the current writable addresses. The [task state test](../test/task-state.test.cjs) checks which run may change a task. The [delivery state test](../test/delivery-state.test.cjs) checks which read may show a report. The [protocol tests](../test/protocol.test.cjs) exercise text parsing. For cross-repository recovery, run `REGENIC_REPO=/path/to/regenic node --experimental-sqlite --test --test-concurrency=1 test/kernel-recovery.integration.cjs test/agent-source-core.integration.cjs` after building both repositories and confirm the [integration test](../test/kernel-recovery.integration.cjs) ran without skipping.
