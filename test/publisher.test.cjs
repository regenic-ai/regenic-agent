const { it } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { GroupStore } = require("../dist/orchestration/store");
const { Inbox, MessageLog } = require("../dist/orchestration/message-log");
const { Publisher } = require("../dist/orchestration/publisher");
const { nextOutbound } = require("../dist/orchestration/flow");

function harness(delivery) {
  const db = new GroupStore(new DatabaseSync(":memory:"));
  const log = new MessageLog(db, () => "2026-12-31T00:00:00.000Z");
  const inbox = new Inbox(log);
  const publisher = new Publisher(
    log,
    inbox,
    { publish() {}, revise() {}, origin() {}, adopt() {} },
    delivery,
    () => true,
    () => "c-origin",
    () => false,
  );
  return { log, publisher };
}

it("keeps a successful send when a sibling fails, and retries the failure with the same id", () => {
  const seen = [];
  let failOnce = true;
  const { log, publisher } = harness({
    send(message) {
      seen.push(message.id);
      if (message.address === "conversation:c-bad" && failOnce) {
        failOnce = false;
        return { status: "failed", reason: "会话不存在" };
      }
      return { status: "sent" };
    },
    receipt() {
      return null;
    },
  });
  const good = publisher.propose({ flowId: "g1", from: "step:step1", address: "conversation:c-good", body: "先发", dedupe: "a" });
  const bad = publisher.propose({ flowId: "g1", from: "step:step1", address: "conversation:c-bad", body: "后发", dedupe: "b" });
  assert.equal(good.state, "awaiting");
  assert.equal(bad.state, "awaiting");
  publisher.approve("g1", "all");
  assert.equal(log.get(good.id).state, "sent");
  assert.equal(log.get(bad.id).state, "failed");
  publisher.retry("g1", bad.id);
  assert.equal(log.get(good.id).state, "sent");
  assert.equal(log.get(bad.id).state, "sent");
  assert.deepEqual(seen.filter((id) => id === bad.id), [bad.id, bad.id]);
  publisher.propose({ flowId: "g1", from: "step:step1", address: "conversation:c-bad", body: "后发", dedupe: "b" });
  assert.equal(log.list("g1").filter((row) => row.kind === "outbound").length, 2);
});

it("replays an unknown receipt with the same id and does not send a second message", () => {
  const sends = [];
  let receipt = null;
  const { log, publisher } = harness({
    send(message) {
      sends.push(message.id);
      return { status: "checking" };
    },
    receipt() {
      return receipt;
    },
  });
  const proposed = publisher.propose({ flowId: "g1", from: "coordinator", body: "发给发起对话", dedupe: "final" });
  assert.equal(proposed.state, "checking");
  publisher.recover();
  assert.equal(log.get(proposed.id).state, "checking");
  receipt = { status: "sent" };
  publisher.recover();
  assert.equal(log.get(proposed.id).state, "sent");
  assert.equal(sends.every((id) => id === proposed.id), true);
  assert.equal(log.list("g1").filter((row) => row.kind === "outbound").length, 1);
});

it("refuses to send an awaiting message unless the user approved it", () => {
  const { publisher } = harness({
    send() {
      return { status: "sent" };
    },
    receipt() {
      return null;
    },
  });
  assert.throws(() => publisher.propose({ flowId: "g1", from: "coordinator", address: "thread:inbox", body: "外部", dedupe: "ext" }), /不能发送/);
  assert.throws(() => nextOutbound("awaiting", "sent"), /不能从 awaiting 变为 sent/);
  assert.throws(() => publisher.retry("g1", "missing"), /找不到这条消息/);
});

it("sends a thread message through the outbox and replays the same id while checking", async () => {
  const sends = [];
  let receipt = { status: "checking" };
  const db = new GroupStore(new DatabaseSync(":memory:"));
  const log = new MessageLog(db, () => "2026-12-31T00:00:00.000Z");
  const inbox = new Inbox(log);
  const publisher = new Publisher(
    log,
    inbox,
    { publish() {}, revise() {}, origin() {}, adopt() {} },
    { send() { return { status: "sent" }; }, receipt() { return null; } },
    () => true,
    () => "c-origin",
    () => false,
    {
      async list() { return []; },
      async send(input) {
        sends.push(input.clientRequestId);
        return receipt;
      },
      async receipt() { return receipt; },
    },
    () => [{ id: "dsh:sess-a", label: "交付运营沟通群", accepts: { text: true, attachments: false, structured: null } }],
  );
  const proposed = publisher.propose({ flowId: "g1", from: "step:step1", address: "thread:dsh:sess-a", body: "发给外部", dedupe: "ext" });
  publisher.approve("g1", [proposed.id]);
  assert.equal(log.get(proposed.id).state, "sending");
  await publisher.flush();
  assert.equal(log.get(proposed.id).state, "checking");
  receipt = { status: "accepted" };
  await publisher.flush();
  assert.equal(log.get(proposed.id).state, "sent");
  assert.deepEqual(sends, [proposed.id]);
});

it("keeps a sent external delivery unchanged and proposes a new message for a later body", async () => {
  const db = new GroupStore(new DatabaseSync(":memory:"));
  const log = new MessageLog(db, () => "2026-12-31T00:00:00.000Z");
  const inbox = new Inbox(log);
  const publisher = new Publisher(
    log,
    inbox,
    { publish() {}, revise() {}, origin() {}, adopt() {} },
    { send() { return { status: "sent" }; }, receipt() { return null; } },
    () => true,
    () => "c-origin",
    () => false,
    {
      async list() { return []; },
      async send(input) { return { status: "accepted", client_request_id: input.clientRequestId, address_id: input.addressId }; },
      async receipt() { return { status: "accepted" }; },
    },
    () => [{ id: "dsh:sess-a", label: "交付运营沟通群", accepts: { text: true, attachments: false, structured: null } }],
  );
  publisher.deliverFinal("g1", "final-1", "c-origin", "第一版", "thread:dsh:sess-a");
  const first = log.get("final-1");
  publisher.approve("g1", [first.id]);
  await publisher.flush();
  assert.equal(log.get("final-1").state, "sent");
  publisher.deliverFinal("g1", "final-1", "c-origin", "第二版", "thread:dsh:sess-a");
  assert.equal(log.get("final-1").body, "第一版");
  assert.equal(log.get("final-1").state, "sent");
  const revision = log.list("g1").find((row) => row.kind === "outbound" && row.id !== "final-1");
  assert.equal(revision.body, "第二版");
  assert.equal(revision.state, "awaiting");
  assert.equal(publisher.finalState("g1", "final-1"), "awaiting");
});

it("delivers a chosen thread address even after it leaves the directory snapshot", async () => {
  const db = new GroupStore(new DatabaseSync(":memory:"));
  const log = new MessageLog(db, () => "2026-12-31T00:00:00.000Z");
  const inbox = new Inbox(log);
  const publisher = new Publisher(
    log,
    inbox,
    { publish() {}, revise() {}, origin() {}, adopt() {} },
    { send() { return { status: "sent" }; }, receipt() { return null; } },
    () => true,
    () => "c-origin",
    () => false,
    {
      async list() { return []; },
      async send(input) { return { status: "accepted", client_request_id: input.clientRequestId, address_id: input.addressId }; },
      async receipt() { return { status: "accepted" }; },
    },
    () => [],
  );
  publisher.deliverFinal("g1", "final-1", "c-origin", "发给已选地址", "thread:dsh:sess-a");
  const delivery = log.get("final-1");
  assert.equal(delivery.recipient, "thread:dsh:sess-a");
  assert.equal(delivery.state, "awaiting");
  publisher.approve("g1", [delivery.id]);
  await publisher.flush();
  assert.equal(log.get("final-1").state, "sent");
});
