/**
 * 集合判定接线测试（2026-11-06）
 *
 * 这一层测的不是「判定规则对不对」（setjudge.test.mjs 管那个），
 * 而是「字典给的 Q 能不能真的驱动判定」——即接线通不通。
 *
 * 断线的典型症状：
 *   ① Q 是 strategy 名（extract_date），筛选员报的是「日期」，
 *      字符串直接比永远不等 → 每题都 partial，A ⊇ Q 一次也判不成；
 *   ② filled 已经是「槽 = 值」，渲染又拼一遍 → 「日期 = 日期 = 2025-07-17」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { getQInterface, buildQ } from "../team/qbuild.js";
import { computeSets, decideSets, renderBySets } from "../team/judge.js";
import { screenerSystemPrompt } from "../team/screener.js";

const DICT = fileURLToPath(new URL("../team/router_dict_v4.json", import.meta.url));
const ctx = getQInterface(DICT);

const Q_DATE = buildQ("When does the Finance team need to confirm the retention scope?", ctx);
const CANDS = [
  { id: 0, block: "Finance will confirm the retention scope by 2025-07-17." },
  { id: 1, block: "Retention scope was discussed at length in the offsite." },
];
const yes = (slot, filled = "日期 = 2025-07-17") => ({
  id: 0, asserts: "yes", slot, filled, confidence: 0.9, type: "fact",
});
const no = { id: 1, asserts: "no", slot: "", filled: "", confidence: 0.8, type: "fact" };

test("字典 Q 的槽名是 strategy，筛选员说中文也能对上", () => {
  assert.equal(Q_DATE.ask[0].slot, "extract_date");
  // 四种说法都要能对齐到同一个槽：英文原样、中文标签、口语别名、疑问词。
  for (const said of ["extract_date", "日期", "deadline", "when"]) {
    const sets = computeSets(CANDS, [yes(said), no], Q_DATE);
    assert.deepEqual(sets.filledSlots, ["extract_date"], `「${said}」没对齐到 extract_date`);
    assert.equal(decideSets(sets), "answer", `「${said}」应判可答`);
  }
});

test("填的是别的槽 → 不硬塞进 Q，判部分覆盖", () => {
  const sets = computeSets(CANDS, [yes("数量", "数量 = 42"), no], Q_DATE);
  assert.deepEqual(sets.filledSlots, []);
  assert.deepEqual(sets.uncovered, ["extract_date"]);
  assert.equal(decideSets(sets), "partial");
});

test("一条断言都没有 → none（跟 Q 无关，A ∩ Q = ∅ 必然成立）", () => {
  const sets = computeSets(CANDS, [no, no], Q_DATE);
  assert.equal(sets.A.length, 0);
  assert.equal(decideSets(sets), "none");
});

test("没有 Q 时按筛选员自己报的槽收，不误判可答", () => {
  // 旧口径：不给 Q 就只数「有没有断言」，不能声称 A ⊇ Q。
  const sets = computeSets(CANDS, [yes("日期"), no], []);
  assert.deepEqual(sets.filledSlots, ["日期"]);
  assert.equal(sets.covered, false);
  assert.equal(decideSets(sets), "partial");
});

test("answer 分支只发 A 集，M 集一条都不出现", () => {
  const sets = computeSets(CANDS, [yes("extract_date"), no], Q_DATE);
  const text = renderBySets(decideSets(sets), sets, { floor: 0.6 });
  assert.match(text, /可答/);
  assert.match(text, /2025-07-17/);
  assert.doesNotMatch(text, /discussed at length/, "M 集不该出现——旁枝就是联想入口");
});

test("filled 已带「槽 = 值」时不再重复拼等号", () => {
  const sets = computeSets(CANDS, [yes("extract_date")], Q_DATE);
  const text = renderBySets("answer", sets, { floor: 0.6 });
  assert.doesNotMatch(text, /日期 = 日期/);
  assert.match(text, /日期 = 2025-07-17/);
});

test("筛选员提示词：集合判定关着时保留收口者口径（旧跑批可比）", () => {
  const p = screenerSystemPrompt(0.6, {});
  assert.match(p, /是语义支持/);
  assert.match(p, /那是收口者的权力/);
  assert.match(p, /M 集同样带原文和你的描述回传给收口者/);
  assert.ok((p.match(/收口者/g) || []).length >= 5);
});

test("筛选员提示词：集合判定开着时切断收口者（mechanical）", () => {
  const p = screenerSystemPrompt(0.6, { mechanical: true });
  // 一刀切干净：判定器口径里一个「收口者」都不留
  assert.equal((p.match(/收口者/g) || []).length, 0);
  assert.match(p, /你是判定器/);
  assert.match(p, /中间没有第二个人复核/);
  assert.match(p, /M 集不进本次材料/);
  assert.doesNotMatch(p, /语义支持/);
  assert.doesNotMatch(p, /最终用不用由收口者定/);
  // 判定口径本身不能被削弱
  assert.match(p, /先拆槽，再填空/);
  assert.match(p, /局部性约束/);
  assert.match(p, /判 yes 就必须写/);
});

test("筛选员提示词：默认不注入 Q 清单（字典的能力不能被兜）", () => {
  // 2026-11-07 主人定：字典的定位是替代筛选员判「问什么」，因为筛选员会被
  // 近似语料诱导（R-E21~22：+5hn → 77.8%）。把清单塞给它，它就只是执行者——
  // A ⊇ Q 判成了，也分不清是字典判对了还是筛选员顺着清单编的。
  const withQ = screenerSystemPrompt(0.6, { Q: Q_DATE });
  assert.match(withQ, /先在心里写定一行/);
  assert.doesNotMatch(withQ, /本次 Q 由字典层给出/);
  assert.doesNotMatch(withQ, /extract_date（日期）/);
});

test("筛选员提示词：qHint=true 才注入封闭清单（兜槽名不稳，不是测字典）", () => {
  const hinted = screenerSystemPrompt(0.6, { Q: Q_DATE, qHint: true });
  assert.match(hinted, /本次 Q 由字典层给出/);
  assert.match(hinted, /extract_date（日期）/);
  assert.match(hinted, /slot 写 "none"/);
});

test("没有 Q 时保持旧口径", () => {
  const withoutQ = screenerSystemPrompt(0.6);
  assert.match(withoutQ, /先在心里写定一行/);
  assert.doesNotMatch(withoutQ, /本次 Q 由字典层给出/);
});

test("Q 建不出来（空问题）时提示词退回旧口径，不注入空清单", () => {
  const empty = buildQ("", ctx);
  assert.equal(empty.size, 0);
  const p = screenerSystemPrompt(0.6, { Q: empty, qHint: true });
  assert.match(p, /先在心里写定一行/);
});
