/**
 * 集合判定测试（2026-11-06）
 *
 * 验的是方法论那张判定表能不能真的算出来：
 *   答   = A ⊇ Q
 *   拒   = S ⊇ C ∧ A ∩ Q = ∅
 *   其余 = 继续搜
 * 每个用例对应一种集合关系，不是「跑通了」就算过。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  alignSlot,
  judgeSet,
  renderSlotOptions,
  renderSetNote,
} from "../team/setjudge.js";

/** 典型的日期题 Q：问截止日期。 */
const Q_DATE = {
  ask: [{ slot: "extract_date", concept: "time_deadline", label: "日期" }],
  anchor: [{ slot: "role", label: "角色定位" }],
  guard: [],
};

/** 典型的「谁负责」题 Q：文档常缺，带 maybe_absent。 */
const Q_OWNER = {
  ask: [{ slot: "extract_entity", concept: "role", label: "实体（谁/哪个团队）" }],
  anchor: [],
  guard: ["maybe_absent"],
};

test("alignSlot：精确匹配 strategy 名", () => {
  assert.equal(alignSlot("extract_date", Q_DATE.ask), "extract_date");
});

test("alignSlot：精确匹配中文标签", () => {
  assert.equal(alignSlot("日期", Q_DATE.ask), "extract_date");
});

test("alignSlot：筛选员报「截止日期」也能对上（标签包含）", () => {
  assert.equal(alignSlot("截止日期", Q_DATE.ask), "extract_date");
});

test("alignSlot：报「负责人」对得上 extract_entity（口语对照表兜住）", () => {
  // 容错层的第一版只做字面包含，「负责人」对不上标签里的「实体」。
  // 补了 SLOT_ALIASES 才通——筛选员说「负责人」是最自然的说法，
  // 接口层得认，不能逼它背字典的概念名。
  assert.equal(alignSlot("负责人", Q_OWNER.ask), "extract_entity");
});

test("alignSlot：对不上就返回 null，不硬塞", () => {
  assert.equal(alignSlot("颜色", Q_DATE.ask), null);
});

test("alignSlot：空串返回 null", () => {
  assert.equal(alignSlot("", Q_DATE.ask), null);
  assert.equal(alignSlot(undefined, Q_DATE.ask), null);
});

test("judgeSet：Q 建不起来 → no_q，不硬判", () => {
  const d = judgeSet({ ask: [], anchor: [], guard: [] }, [{ asserts: "yes", slot: "x" }]);
  assert.equal(d.action, "no_q");
  assert.equal(d.filled.length, 0);
});

test("judgeSet：A ⊇ Q → answer", () => {
  const d = judgeSet(Q_DATE, [
    { asserts: "yes", slot: "extract_date", filled: "日期 = 2025-07-06" },
    { asserts: "no", slot: "" },
  ]);
  assert.equal(d.action, "answer");
  assert.deepEqual(d.filled, ["extract_date"]);
  assert.deepEqual(d.empty, []);
  assert.equal(d.a_count, 1);
  assert.equal(d.m_count, 1);
});

test("judgeSet：A ∩ Q = ∅ + |M|>0 + 覆盖到顶 → refuse（热主题缺断言）", () => {
  const d = judgeSet(
    Q_OWNER,
    [
      { asserts: "no", slot: "" },
      { asserts: "no", slot: "" },
      { asserts: "no", slot: "" },
    ],
    { exhausted: true }
  );
  assert.equal(d.action, "refuse");
  assert.equal(d.m_count, 3);
  assert.deepEqual(d.filled, []);
});

test("judgeSet：A ∩ Q = ∅ + |M|>0 但覆盖没到顶 → 不许拒，继续搜", () => {
  const d = judgeSet(
    Q_OWNER,
    [{ asserts: "no", slot: "" }, { asserts: "no", slot: "" }],
    { searched: 2, candidates: 10 }
  );
  assert.equal(d.action, "search_more");
});

test("judgeSet：A ∩ Q = ∅ 且 |M|=0（冷主题检索空）→ 继续搜，不拒", () => {
  const d = judgeSet(Q_OWNER, [], { exhausted: true });
  assert.equal(d.action, "search_more");
  assert.match(d.why, /一条都没搜到/);
});

test("judgeSet：断言有但没落到所问的槽 → 继续搜，不算 answer", () => {
  // 这条对应「谓词对齐」硬纪律：讲了别的事，不等于答了这题。
  const d = judgeSet(Q_DATE, [
    { asserts: "yes", slot: "none", filled: "提到了某个团队" },
  ]);
  assert.equal(d.action, "search_more");
  assert.equal(d.a_count, 1);
  assert.deepEqual(d.filled, []);
});

test("judgeSet：多槽 Q 部分填充 → 继续搜", () => {
  const Q2 = {
    ask: [
      { slot: "extract_date", label: "日期" },
      { slot: "extract_entity", label: "实体（谁/哪个团队）" },
    ],
    anchor: [],
    guard: [],
  };
  const d = judgeSet(Q2, [{ asserts: "yes", slot: "extract_date", filled: "日期 = 2025-07-06" }]);
  assert.equal(d.action, "search_more");
  assert.deepEqual(d.filled, ["extract_date"]);
  assert.deepEqual(d.empty, ["extract_entity"]);
});

test("judgeSet：多槽 Q 全覆盖 → answer", () => {
  const Q2 = {
    ask: [
      { slot: "extract_date", label: "日期" },
      { slot: "extract_entity", label: "实体（谁/哪个团队）" },
    ],
    anchor: [],
    guard: [],
  };
  const d = judgeSet(Q2, [
    { asserts: "yes", slot: "extract_date" },
    { asserts: "yes", slot: "extract_entity" },
  ]);
  assert.equal(d.action, "answer");
});

test("judgeSet：覆盖度刚好过阈值也算到顶", () => {
  const d = judgeSet(Q_OWNER, [{ asserts: "no", slot: "" }], {
    searched: 9,
    candidates: 10,
    threshold: 0.9,
  });
  assert.equal(d.action, "refuse");
  assert.equal(d.coverage, 0.9);
});

test("renderSlotOptions：给出封闭清单 + maybe_absent 提醒", () => {
  const s = renderSlotOptions(Q_OWNER);
  assert.match(s, /extract_entity/);
  assert.match(s, /只能从这几个里选/);
  assert.match(s, /找不到就照实报 no/);
});

test("renderSlotOptions：Q 为空返回空串", () => {
  assert.equal(renderSlotOptions({ ask: [] }), "");
});

test("renderSetNote：refuse 分支不渲染任何候选原文（纯负向）", () => {
  const d = judgeSet(Q_OWNER, [{ asserts: "no", slot: "" }], { exhausted: true });
  const s = renderSetNote(d, Q_OWNER);
  assert.match(s, /A ∩ Q = ∅/);
  assert.match(s, /不要附带任何线索原文/);
});

test("renderSetNote：no_q 不注入", () => {
  assert.equal(renderSetNote({ action: "no_q" }, { ask: [] }), "");
});

test("renderSetNote：answer 分支要求标依据", () => {
  const d = judgeSet(Q_DATE, [{ asserts: "yes", slot: "extract_date" }]);
  const s = renderSetNote(d, Q_DATE);
  assert.match(s, /A ⊇ Q/);
  assert.match(s, /标出依据/);
});
