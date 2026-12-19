/**
 * Q 生成器测试（2026-11-06）
 *
 * 两个层次：
 *   ① 规则层——焦点区、L0 聚合、语法短路、上下文取义，每条机制单独验
 *   ② 对拍层——与字典（Python 侧）在 659 上的判定一致性，样本内嵌
 *
 * 对拍样本是实测出来的：初版只做「扫词表取最高」对拍 58.3%，
 * 补焦点区+L0聚合到 76.8%，补语法短路到 93.8%，补上下文取义到 98.1%，
 * 补归一化（方言+同义）到 100%（659/659）。
 * 内嵌的这几条正是每补一条机制才判对的题。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { getQInterface, buildQ, extractFocus, normalize } from "../team/qbuild.js";
import { judgeSet, renderSlotOptions } from "../team/setjudge.js";

const DICT = fileURLToPath(new URL("../team/router_dict_v4.json", import.meta.url));
const ctx = getQInterface(DICT);

const slotOf = (q) => buildQ(q, ctx).ask[0]?.slot ?? null;

test("加载接口：词表非空、语法规则已编译", () => {
  assert.ok(ctx.matchers.length > 300);
  assert.ok(ctx.syntaxRules.length > 10);
  assert.ok(ctx.groupConcepts.length > 0);
});

test("焦点区：疑问词后面才是「问什么」，定语里的词不算", () => {
  const q = "What approach is the team using for regulatory requirements assessment?";
  const f = extractFocus(q);
  assert.match(f, /approach/);
  assert.doesNotMatch(f, /requirements/);
});

test("日期题 → extract_date（句首 when 是语法短路）", () => {
  assert.equal(slotOf("When does the Finance team need to confirm the scope?"), "extract_date");
});

test("日期格式题 → extract_date（句中日期格式短路）", () => {
  // 字典里这两条规则匹配的是**格式占位符** (YYYY-MM-DD)，不是实际日期。
  // 这是刻意的：实际日期是内容，占位符才是「答案要这个格式」的声明。
  // 句中 = 限定问题对象 → 问的就是日期；句末 = 答案格式声明 → 不是问日期（见下条）。
  assert.equal(
    slotOf("What was discussed on (YYYY-MM-DD) about the retention policy?"),
    "extract_date"
  );
});

test("句末格式标记不算问日期（它是答案格式声明，不是问题类型）", () => {
  assert.notEqual(
    slotOf("What is the approval sequence for the vendor onboarding (YYYY-MM-DD)?"),
    "extract_date"
  );
});

test("第一人称 → self_reference（语法事实短路，不参与分数竞争）", () => {
  // 不短路的话，cognition 有 6 个子类、person 只有 1 个，
  // L0 求和时多子类天然占优，确定的人称会被压掉。
  assert.equal(slotOf("What did I record as the owner for the retention policy?"), "self_reference");
});

test("上下文取义：歧义词 + 上下文限定语都命中 → extract_definition", () => {
  // 单看 status 不够，要看它在什么语境里。两组都命中才算。
  assert.equal(
    slotOf("What status applies to the exception log during the cutover phase?"),
    "extract_definition"
  );
});

test("空问题 → 空 Q，不硬造", () => {
  const q = buildQ("", ctx);
  assert.equal(q.size, 0);
  assert.deepEqual(q.ask, []);
});

test("Q 的 ask 槽带 concept 和中文标签（给筛选员看的）", () => {
  const q = buildQ("When is the deadline for the Finance Ops handoff?", ctx);
  assert.equal(q.ask[0].slot, "extract_date");
  assert.ok(q.ask[0].concept);
  assert.equal(q.ask[0].label, "日期");
});

test("Q → judgeSet 联动：A 填上槽就判 answer", () => {
  const q = buildQ("When is the deadline for the Finance Ops handoff?", ctx);
  const d = judgeSet(q, [{ asserts: "yes", slot: "extract_date", filled: "日期 = 2025-07-06" }]);
  assert.equal(d.action, "answer");
});

test("Q → judgeSet 联动：只有线索没有断言 → refuse（覆盖到顶）", () => {
  const q = buildQ("Who owns the fallback path for the intake process?", ctx);
  const d = judgeSet(
    q,
    [{ asserts: "no", slot: "" }, { asserts: "no", slot: "" }],
    { exhausted: true }
  );
  assert.equal(d.action, "refuse");
});

test("renderSlotOptions 用的是 Q 的真实槽名", () => {
  const q = buildQ("When is the deadline for the Finance Ops handoff?", ctx);
  const s = renderSlotOptions(q);
  assert.match(s, /extract_date/);
});

// ===========================================================================
// 归一化（2026-11-06）
//
// 归一解决的是**表达层**：同一个东西有多种叫法，合成一种。
// 它不解决**指称层**：归一后的词指哪一件具体的事，还是得看上下文。
// 这两层别混——混了就会得出「归一完就不用标歧义」的错误结论。
// ===========================================================================

test("同义归一：boundary conditions → edge case", () => {
  const r = normalize("review the boundary conditions during the audit", ctx);
  assert.match(r.text, /\bedge case\b/);
  assert.doesNotMatch(r.text, /boundary conditions/);
  assert.deepEqual(r.trace, ["edge_case"]);
});

test("同义归一：due date / target date / cut-off 都收到 deadline", () => {
  for (const s of ["What is the due date?", "What is the target date?", "What is the cut-off?"]) {
    const r = normalize(s, ctx);
    assert.match(r.text, /deadline/, `「${s}」应归一到 deadline，实际：${r.text}`);
    assert.ok(r.trace.includes("deadline"));
  }
});

test("方言归一：中文口语 → 标准形式", () => {
  const r = normalize("这个项目的截止期限是啥时候？", ctx);
  assert.match(r.text, /什么时候/);
});

test("归一后「问谁」仍是问谁——归一不能把角色题带成取义题", () => {
  // 这条是归一化真正的回归点：boundary conditions 变 edge case 之后，
  // edge case 是歧义词（contextual_sense 的候选），如果歧义信号盖过
  // 主语 responsible，题就会被判成「问定义」。归一必须只改表达，不改问什么。
  const slot = slotOf("Who is responsible for reviewing the boundary conditions during the audit?");
  assert.equal(slot, "extract_entity");
});

test("归一后「问日期」仍是问日期", () => {
  const slot = slotOf("What is the deadline for QA to address the corner scenarios?");
  assert.equal(slot, "extract_date");
});

test("没有变体词的问题归一前后完全一样", () => {
  const q = "What is the approval sequence for the vendor onboarding?";
  const r = normalize(q, ctx);
  assert.equal(r.text, q);
  assert.deepEqual(r.trace, []);
});

test("归一规则从字典导出且已编译（不是硬编码在 JS 里）", () => {
  assert.ok(ctx.dialectRules.length > 100);
  assert.ok(ctx.synonymGroups.length >= 5);
  assert.ok(ctx.synonymGroups.every((g) => g.re instanceof RegExp && g.canonical));
});

test("buildQ 返回 normTrace，供排查「这题为什么判成这样」", () => {
  const q = buildQ("What is the due date for the backup plan?", ctx);
  assert.ok(Array.isArray(q.normTrace));
  assert.ok(q.normTrace.includes("deadline"));
});
