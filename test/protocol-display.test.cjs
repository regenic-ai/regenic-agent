const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { displayReply } = require("../dist/protocol");

describe("schedule report text", () => {
  it("hides an indented note and keeps the answer", () => {
    const shown = displayReply("SAY\n可见回答\n  NOTE\n内部备注");
    assert.equal(shown.body, "可见回答");
    assert.equal(shown.body.includes("内部备注"), false);
  });

  it("reads a CRLF reply as the answer only", () => {
    const shown = displayReply("SAY\r\n可见回答\r\nNOTE\r\n内部备注");
    assert.equal(shown.body, "可见回答");
    assert.equal(shown.detail.includes("NOTE"), true);
  });

  it("keeps a note that is only an example inside a fence", () => {
    const shown = displayReply("SAY\n可见回答\n```\nNOTE\n示例\n```\n后面的正文");
    assert.equal(shown.body, "可见回答\n```\nNOTE\n示例\n```\n后面的正文");
  });
});
