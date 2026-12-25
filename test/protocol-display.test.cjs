const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { sourceReply } = require("../dist/source-face");

describe("schedule report text", () => {
  it("keeps a reply that mentions a note heading", () => {
    const shown = sourceReply("可见回答\n  NOTE\n内部备注");
    assert.equal(shown.text, "可见回答\n  NOTE\n内部备注");
    assert.equal(shown.record, false);
  });

  it("keeps a CRLF reply as written", () => {
    const shown = sourceReply("SAY\r\n可见回答\r\nNOTE\r\n内部备注");
    assert.equal(shown.text, "SAY\r\n可见回答\r\nNOTE\r\n内部备注");
  });

  it("keeps a note that is only an example inside a fence", () => {
    const shown = sourceReply("可见回答\n```\nNOTE\n示例\n```\n后面的正文");
    assert.equal(shown.text, "可见回答\n```\nNOTE\n示例\n```\n后面的正文");
  });
});
