const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { questionItems, validateAnswers } = require("../dist/questions");
describe("unified prompt fields on question cards", () => {
  it("keeps detail, option notes, the emphasized option, and skip from a kernel prompt", () => {
    const items = questionItems({
      items: [{
        id: "plan",
        prompt: "按这个计划执行？",
        detail: "1. 导出\n2. 校验",
        options: ["执行", "再改改"],
        option_notes: { "执行": "按上面的步骤" },
        emphasized: "执行",
        multi: false,
        custom: false,
        skip: true,
      }],
    });
    assert.equal(items[0].detail, "1. 导出\n2. 校验");
    assert.equal(items[0].option_notes["执行"], "按上面的步骤");
    assert.equal(items[0].emphasized, "执行");
    assert.equal(items[0].skip, true);
  });

  it("accepts a skipped question only when the prompt allows skipping", () => {
    const base = { id: "q", prompt: "补充说明", options: ["好"], multi: false, custom: false };
    assert.deepEqual(validateAnswers([{ ...base, skip: true }], [{ id: "q", selected: [] }]), []);
    assert.deepEqual(validateAnswers([{ ...base, skip: true }], []), []);
    assert.deepEqual(validateAnswers([base], [{ id: "q", selected: [] }]), ["请选择一个"]);
    assert.deepEqual(validateAnswers([{ ...base, skip: true }], [{ id: "q", selected: ["没有的"] }]), ["请按给出的选项回答"]);
  });

});
