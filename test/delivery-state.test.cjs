const test = require("node:test");
const assert = require("node:assert/strict");
const { deliveryFeedAction, nextDeliveryDelay } = require("../dist/delivery-state");
const { readScheduleDeliveries } = require("../dist/kernel");

test("only a valid empty page can show a saved delivery", () => {
  assert.deepEqual(deliveryFeedAction({ status: "caught_up", hasCursor: true, hasPending: true }), {
    show: true,
    advance: false,
    retry: false,
  });
  for (const status of ["unavailable", "invalid", "unsupported"]) {
    assert.equal(deliveryFeedAction({ status, hasCursor: true, hasPending: true }).show, false);
    assert.equal(deliveryFeedAction({ status, hasCursor: true, hasPending: true }).retry, true);
  }
  assert.deepEqual(deliveryFeedAction({ status: "unsupported", hasCursor: false, hasPending: false }), {
    show: false,
    advance: false,
    retry: false,
  });
  assert.equal(deliveryFeedAction({ status: "page", hasCursor: false, hasPending: false }).advance, true);
  assert.equal(nextDeliveryDelay(1), 0);
  assert.equal(nextDeliveryDelay(2), 250);
});

test("a malformed schedule page is not an empty page", () => {
  const notify = {
    key: "daily/1",
    schedule_id: "daily",
    run_id: "run-1",
    destination_id: "bubble-1",
    body: "日报",
    disposition: "notify",
  };
  assert.equal(readScheduleDeliveries({}, "1").status, "invalid");
  assert.equal(readScheduleDeliveries({
    deliveries: [{ key: "daily/1", disposition: "cancelled" }],
    cursor: "2",
  }, "1").status, "invalid");
  assert.equal(readScheduleDeliveries({
    deliveries: [notify, { key: "daily/2", disposition: "cancelled" }],
    cursor: "2",
  }, "1").status, "invalid");
  assert.equal(readScheduleDeliveries({ deliveries: [], cursor: "2" }, "1").status, "caught_up");
  const page = readScheduleDeliveries({ deliveries: [notify], cursor: "2" }, "1");
  assert.equal(page.status, "page");
  assert.equal(page.deliveries.length, 1);
});
