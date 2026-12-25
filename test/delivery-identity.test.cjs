const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, describe, it } = require("node:test");
const { DeliverySync } = require("../dist/delivery-sync");
const { createHttpKernel } = require("../dist/kernel");
const { AgentStore } = require("../dist/store");

const roots = [];

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function bubble(id, requestId) {
  return {
    id,
    role: "user",
    kind: "text",
    body: "每天调研",
    client_id: null,
    task_id: null,
    turn_state: "done",
    note: null,
    client_request_id: requestId,
    steer_run_id: null,
    start_request: null,
    seq: 1,
    created_at: "2026-12-21T09:00:00.000Z",
  };
}

function delivery(key, patch = {}) {
  return {
    key,
    schedule_id: "daily",
    run_id: key,
    destination_id: "session-a",
    body: "可见回答",
    disposition: "notify",
    ...patch,
  };
}

async function open() {
  const root = await mkdtemp(join(tmpdir(), "regenic-agent-delivery-"));
  roots.push(root);
  const store = new AgentStore(join(root, "agent.db"));
  const shown = [];
  const sync = new DeliverySync(store, () => "2026-12-21T09:01:00.000Z", (body) => shown.push(body));
  return { store, shown, sync };
}

describe("schedule delivery identity", () => {
  it("keeps app and request identity, including an older payload that omits them", async () => {
    const kernel = createHttpKernel({
      origin: "http://kernel.test",
      personalKey: "k",
      fetch: async () => new Response(JSON.stringify({
        deliveries: [
          delivery("new", { app_id: "regenic.agent", request_id: "req-1" }),
          delivery("old"),
          delivery("blank", { app_id: "  ", request_id: "" }),
        ],
        cursor: "3",
      }), { status: 200 }),
    });
    const page = await kernel.listScheduleDeliveries(null);
    assert.equal(page.status, "page");
    assert.equal(page.deliveries[0].app_id, "regenic.agent");
    assert.equal(page.deliveries[0].request_id, "req-1");
    assert.equal(page.deliveries[1].app_id, undefined);
    assert.equal(page.deliveries[1].request_id, undefined);
    assert.equal(page.deliveries[2].app_id, undefined);
    assert.equal(page.deliveries[2].request_id, undefined);
  });

  it("displays the unattended reply without its header or private notes", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    sync.ingest(delivery("report", { body: "REPLY\n今日调研\nNOTE\n内部记录", request_id: "req-1" }));
    sync.project();
    sync.project();
    assert.deepEqual(shown, ["今日调研\nNOTE\n内部记录\n\n关于「每天调研」"]);
  });

  it("shows one session to its own app, and cites only the request that matches", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    sync.ingest(delivery("mine", { app_id: "regenic.agent", request_id: "req-1" }));
    sync.ingest(delivery("other-app", { app_id: "other.app", request_id: "req-1", body: "别的应用" }));
    sync.ingest(delivery("other-request", { app_id: "regenic.agent", request_id: "req-2", body: "同会话的另一份" }));
    sync.ingest(delivery("legacy", { body: "旧内核" }));
    sync.ingest(delivery("unknown", {
      destination_id: "missing-session",
      app_id: "regenic.agent",
      request_id: "session-a",
      body: "不该投递",
    }));
    sync.ingest(delivery("quiet", { disposition: "quiet", body: "QUIET" }));
    sync.ingest(delivery("note", { body: "NOTE\n内部备注" }));
    sync.project();
    sync.project();
    assert.deepEqual(shown, [
      "可见回答\n\n关于「每天调研」",
      "同会话的另一份",
      "旧内核\n\n关于「每天调研」",
      "NOTE\n内部备注\n\n关于「每天调研」",
    ]);
    assert.equal(store.delivery("other-app").shown, 0);
    assert.equal(store.delivery("unknown").shown, 0);
    assert.equal(store.delivery("quiet").shown, 0);
    assert.equal(store.delivery("note").shown, 1);
    assert.equal(store.delivery("mine").app_id, "regenic.agent");
    assert.equal(store.delivery("mine").request_id, "req-1");
  });

  it("replaces an unshown note with the later answer, once", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    sync.ingest(delivery("daily", {
      app_id: "regenic.agent",
      request_id: "req-1",
      message_id: "m1",
      revision: 1,
      body: "NOTE\n内部备注",
    }));
    sync.project();
    assert.deepEqual(shown, ["NOTE\n内部备注\n\n关于「每天调研」"]);
    assert.equal(store.delivery("daily").shown, 1);
    assert.equal(store.delivery("daily").body, "NOTE\n内部备注");
    const restarted = new DeliverySync(store, () => "2026-12-21T09:02:00.000Z", (body) => shown.push(body));
    restarted.ingest(delivery("daily", {
      app_id: "other.app",
      destination_id: "session-b",
      request_id: "req-1",
      message_id: "m1",
      revision: 2,
      body: "别的应用",
    }));
    restarted.ingest(delivery("daily", {
      app_id: "regenic.agent",
      request_id: "req-1",
      message_id: "m1",
      revision: 1,
      body: "旧修订",
    }));
    restarted.ingest(delivery("daily", {
      app_id: "regenic.agent",
      request_id: "req-1",
      message_id: "m1",
      revision: 2,
      body: "日报已完成",
    }));
    restarted.ingest(delivery("daily-2", {
      app_id: "regenic.agent",
      request_id: "req-1",
      message_id: "m2",
      revision: 1,
      body: "另一条消息",
    }));
    restarted.project();
    restarted.project();
    assert.deepEqual(shown, ["NOTE\n内部备注\n\n关于「每天调研」", "另一条消息\n\n关于「每天调研」"]);
    assert.equal(store.delivery("daily").body, "NOTE\n内部备注");
    assert.equal(store.delivery("daily").destination_id, "session-a");
    assert.equal(store.delivery("daily").app_id, "regenic.agent");
    assert.equal(store.delivery("daily").shown, 1);
  });

  it("keeps quiet and cancelled terminal when a later answer arrives", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    sync.ingest(delivery("quiet-key", { body: "NOTE\n内部备注", revision: 1 }));
    sync.ingest(delivery("quiet-key", { disposition: "quiet", body: null, revision: 2 }));
    sync.ingest(delivery("quiet-key", { body: "日报已完成", revision: 3 }));
    sync.ingest(delivery("cancel-key", { body: "日报已完成", revision: 1 }));
    sync.ingest(delivery("cancel-key", { disposition: "cancelled", body: null, revision: 2 }));
    sync.ingest(delivery("cancel-key", { body: "日报已完成", revision: 3 }));
    sync.project();
    assert.deepEqual(shown, []);
    assert.equal(store.delivery("quiet-key").disposition, "quiet");
    assert.equal(store.delivery("cancel-key").disposition, "cancelled");
  });

  it("keeps every unshown message of a trigger quiet after cancel, including across a restart", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    store.insertBubble(bubble("session-b", "req-b"));
    const message = (key, occurrence, destination = "session-a") => delivery(key, {
      app_id: "regenic.agent",
      request_id: destination === "session-a" ? "req-1" : "req-b",
      destination_id: destination,
      occurrence_id: occurrence,
      scope: "message",
      body: "日报已完成",
    });
    sync.ingest(message("daily/w/m1", "w"));
    sync.ingest(message("daily/w/m2", "w"));
    sync.ingest(delivery("daily/w", {
      app_id: "regenic.agent",
      destination_id: "session-a",
      occurrence_id: "w",
      scope: "occurrence",
      disposition: "cancelled",
      body: null,
    }));
    sync.project();
    assert.deepEqual(shown, []);
    const restarted = new DeliverySync(store, () => "2026-12-21T09:02:00.000Z", (body) => shown.push(body));
    restarted.ingest(message("daily/w/m3", "w"));
    restarted.ingest(message("daily/next/m1", "next"));
    restarted.ingest(message("daily/w/other", "w", "session-b"));
    restarted.project();
    assert.deepEqual(shown, [
      "日报已完成\n\n关于「每天调研」",
      "日报已完成\n\n关于「每天调研」",
    ]);
    assert.equal(store.delivery("daily/w/m1").shown, 0);
    assert.equal(store.delivery("daily/w/m3").shown, 0);
    assert.equal(store.delivery("daily/next/m1").shown, 1);
    assert.equal(store.delivery("daily/w/other").shown, 1);
  });

  it("keeps a quiet trigger from showing a message that arrived first", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    sync.ingest(delivery("daily/w/m2", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      body: "日报已完成",
    }));
    sync.ingest(delivery("daily/w", {
      app_id: "regenic.agent",
      destination_id: "session-a",
      occurrence_id: "w",
      scope: "occurrence",
      disposition: "quiet",
      body: null,
    }));
    sync.project();
    assert.deepEqual(shown, []);
    assert.equal(store.delivery("daily/w/m2").shown, 0);
  });

  it("keeps the highest revision when a later page repeats the same text", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    sync.ingest(delivery("daily", {
      app_id: "regenic.agent",
      request_id: "req-1",
      message_id: "m1",
      revision: 1,
      body: "A",
    }));
    sync.ingest(delivery("daily", {
      app_id: "regenic.agent",
      request_id: "req-1",
      message_id: "m1",
      revision: 3,
      body: "A",
    }));
    sync.ingest(delivery("daily", {
      app_id: "regenic.agent",
      request_id: "req-1",
      message_id: "m1",
      revision: 2,
      body: "B",
    }));
    sync.project();
    sync.project();
    assert.deepEqual(shown, ["A\n\n关于「每天调研」"]);
    assert.equal(store.delivery("daily").revision, 3);
    assert.equal(store.delivery("daily").body, "A");
  });

  it("shows the answer that arrives after a note summary", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    sync.ingest(delivery("daily/w", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      body: "NOTE\n内部备注",
    }));
    sync.ingest(delivery("daily/w/m2", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      message_id: "m2",
      body: "日报已完成",
    }));
    sync.project();
    sync.project();
    assert.deepEqual(shown, ["NOTE\n内部备注\n\n关于「每天调研」", "日报已完成\n\n关于「每天调研」"]);
    assert.equal(store.delivery("daily/w").shown, 1);
    assert.equal(store.delivery("daily/w").body, "NOTE\n内部备注");
  });

  it("keeps an invisible higher revision from restoring an older body", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    const row = (revision, body) => delivery("daily/w/m1", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      message_id: "m1",
      revision,
      body,
    });
    sync.ingest(row(1, "旧内容"));
    sync.ingest(row(3, "NOTE\n已转内部"));
    sync.project();
    assert.deepEqual(shown, ["NOTE\n已转内部\n\n关于「每天调研」"]);
    assert.equal(store.delivery("daily/w/m1").revision, 3);
    assert.equal(store.delivery("daily/w/m1").body, "NOTE\n已转内部");
    const restarted = new DeliverySync(store, () => "2026-12-21T09:02:00.000Z", (body) => shown.push(body));
    restarted.ingest(row(2, "旧内容"));
    restarted.project();
    assert.deepEqual(shown, ["NOTE\n已转内部\n\n关于「每天调研」"]);
    assert.equal(store.delivery("daily/w/m1").revision, 3);
    restarted.ingest(row(4, "新回答"));
    restarted.ingest(delivery("daily/w/m2", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      message_id: "m2",
      revision: 1,
      body: "旧内容",
    }));
    restarted.project();
    restarted.project();
    assert.deepEqual(shown, [
      "NOTE\n已转内部\n\n关于「每天调研」",
      "旧内容\n\n关于「每天调研」",
    ]);
    assert.equal(store.delivery("daily/w/m1").shown, 1);
    assert.equal(store.delivery("daily/w/m2").shown, 1);
    assert.equal(store.meta("delivery-hold:" + JSON.stringify(["regenic.agent", "session-a", "daily", "w"])), null);
  });

  it("fills an empty message id without showing the summary twice", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    const summary = delivery("daily/w", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      revision: 0,
      body: "日报已完成",
    });
    const answer = delivery("daily/w", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      message_id: "m1",
      revision: 1,
      body: "日报已完成",
    });
    sync.ingest(summary);
    sync.ingest(answer);
    assert.equal(store.delivery("daily/w").message_id, "m1");
    assert.equal(store.delivery("daily/w").revision, 1);
    assert.equal(store.delivery("daily/w").shown, 0);
    const restarted = new DeliverySync(store, () => "2026-12-21T09:02:00.000Z", (body) => shown.push(body));
    restarted.ingest(delivery("daily/w", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      message_id: "m2",
      revision: 2,
      body: "另一条",
    }));
    restarted.ingest(delivery("daily/w", {
      app_id: "other.app",
      request_id: "req-1",
      occurrence_id: "w",
      message_id: "m9",
      revision: 4,
      body: "别的应用",
    }));
    assert.equal(store.delivery("daily/w").message_id, "m1");
    assert.equal(store.delivery("daily/w").body, "日报已完成");
    restarted.ingest(delivery("daily/w", {
      app_id: "regenic.agent",
      destination_id: "session-a",
      occurrence_id: "w",
      scope: "occurrence",
      disposition: "cancelled",
      body: null,
    }));
    restarted.ingest(delivery("daily/next", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "next",
      scope: "message",
      message_id: "m1",
      body: "下一班",
    }));
    restarted.project();
    restarted.project();
    assert.deepEqual(shown, ["下一班\n\n关于「每天调研」"]);
    assert.equal(store.delivery("daily/w").shown, 0);
    assert.equal(store.delivery("daily/next").shown, 1);
  });

  it("keeps a shown summary shown when its message id arrives later", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    sync.ingest(delivery("daily/w", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      revision: 0,
      body: "日报已完成",
    }));
    sync.project();
    sync.ingest(delivery("daily/w", {
      app_id: "regenic.agent",
      request_id: "req-1",
      occurrence_id: "w",
      scope: "message",
      message_id: "m1",
      revision: 1,
      body: "日报已完成",
    }));
    sync.project();
    assert.deepEqual(shown, ["日报已完成\n\n关于「每天调研」"]);
    assert.equal(store.delivery("daily/w").message_id, "m1");
    assert.equal(store.delivery("daily/w").shown, 1);
  });

  it("keeps a cancellation unshown when it arrives before the report is displayed", async () => {
    const { store, shown, sync } = await open();
    store.insertBubble(bubble("session-a", "req-1"));
    sync.ingest(delivery("daily", { app_id: "regenic.agent", request_id: "req-1" }));
    sync.ingest(delivery("daily", { disposition: "cancelled", body: null }));
    sync.project();
    assert.deepEqual(shown, []);
    assert.equal(store.delivery("daily").disposition, "cancelled");
    assert.equal(store.delivery("daily").shown, 0);
  });
});
