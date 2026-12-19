import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseAnchor, parsePassageAnchor, toIso, shiftDays,
  extractDates, extractTime, absolutize, dateWindow, analyze,
} from "../datecalc.js";

// 锚点：2025-07-16 是周三（getUTCDay=3）
const WED = parseAnchor("2025-07-16T10:00:00");
// 锚点：2025-07-18 是周五（getUTCDay=5）
const FRI = parseAnchor("2025-07-18T10:00:00");

// ── 锚点解析 ─────────────────────────────────────────────────────────
test("parseAnchor: ISO 与空格两种写法都能解", () => {
  assert.deepEqual(parseAnchor("2025-07-16T10:00:00"), { y: 2025, mo: 7, d: 16, hh: 10, mm: 0 });
  assert.deepEqual(parseAnchor("2025-07-16 10:00"), { y: 2025, mo: 7, d: 16, hh: 10, mm: 0 });
  assert.equal(parseAnchor("not-a-date"), null);
});

test("parseAnchor: 非法日期不通过（2月30日）", () => {
  assert.equal(parseAnchor("2025-02-30"), null);
});

test("parsePassageAnchor: 从 passage 头部行取 timestamp", () => {
  const a = parsePassageAnchor("[user=U1 / timestamp=2025-07-16T10:00:00 / msg_node=Msg_1]\n正文");
  assert.equal(toIso(a), "2025-07-16");
});

// ── 星期映射（date_calc 原版在此错一天，此处回归守护）────────────────
test("星期：by Friday 从周三算到本周五，不是周四", () => {
  const { matches } = extractDates("please confirm by Friday", WED);
  assert.equal(matches.find((m) => /friday/i.test(m.text))?.iso, "2025-07-18");
});

test("星期：锚点本身是周五，by Friday 取当天（R-T05）", () => {
  const { matches } = extractDates("confirm by Friday", FRI);
  assert.equal(matches.find((m) => /friday/i.test(m.text))?.iso, "2025-07-18");
});

test("星期：锚点本身是周五，after Friday 取下一周周五", () => {
  const { matches } = extractDates("review after Friday", FRI);
  assert.equal(matches.find((m) => /after friday/i.test(m.text))?.iso, "2025-07-25");
});

test("星期：锚点本身是周五，next Friday 取下一周周五", () => {
  const { matches } = extractDates("next Friday standup", FRI);
  assert.equal(matches.find((m) => /next friday/i.test(m.text))?.iso, "2025-07-25");
});

test("星期：monday 从周三算到下周一共 5 天", () => {
  const { matches } = extractDates("by Monday", WED);
  assert.equal(matches.find((m) => /monday/i.test(m.text))?.iso, "2025-07-21");
});

test("星期：sunday 从周三算 4 天", () => {
  const { matches } = extractDates("by Sunday", WED);
  assert.equal(matches.find((m) => /sunday/i.test(m.text))?.iso, "2025-07-20");
});

// ── 相对日 ───────────────────────────────────────────────────────────
test("相对日：today / tomorrow / yesterday / day after tomorrow", () => {
  const { matches } = extractDates("yesterday we agreed, today we ship, tomorrow review, day after tomorrow freeze", WED);
  const at = (re) => matches.find((m) => re.test(m.text))?.iso;
  assert.equal(at(/yesterday/i), "2025-07-15");
  assert.equal(at(/^today$/i), "2025-07-16");
  assert.equal(at(/^tomorrow$/i), "2025-07-17");
  assert.equal(at(/day after tomorrow/i), "2025-07-18");
});

test("相对日：in 3 days / in 2 weeks", () => {
  const { matches } = extractDates("in 3 days and in 2 weeks", WED);
  assert.equal(matches.find((m) => /in 3 days/i.test(m.text))?.iso, "2025-07-19");
  assert.equal(matches.find((m) => /in 2 weeks/i.test(m.text))?.iso, "2025-07-30");
});

test("周锚：this week / next week / EOW 都落周五", () => {
  const { matches } = extractDates("this week, next week, EOW", WED);
  assert.equal(matches.find((m) => /this week/i.test(m.text))?.iso, "2025-07-18");
  assert.equal(matches.find((m) => /next week/i.test(m.text))?.iso, "2025-07-25");
  assert.equal(matches.find((m) => /eow/i.test(m.text))?.iso, "2025-07-18");
});

test("next month：下月 1 日，跨年正确", () => {
  const dec = parseAnchor("2025-12-10");
  assert.equal(extractDates("next month", dec).matches[0].iso, "2026-01-01");
});

// ── 绝对日期 ─────────────────────────────────────────────────────────
test("绝对日期：YYYY-MM-DD 原样保留", () => {
  const { matches } = extractDates("snapshot on 2025-08-06 18:00", WED);
  assert.equal(matches[0].iso, "2025-08-06");
});

test("绝对日期：Month D, YYYY", () => {
  const { matches } = extractDates("due August 5, 2025", WED);
  assert.equal(matches[0].iso, "2025-08-05");
});

test("绝对日期：MM/DD/YYYY", () => {
  const { matches } = extractDates("due 08/05/2025", WED);
  assert.equal(matches[0].iso, "2025-08-05");
});

test("无年份月-日：按锚点年补，跨年判 +1", () => {
  assert.equal(extractDates("before Aug-5 buffer lock", WED).matches[0].iso, "2025-08-05");
  // 锚点 2025-12-20 说 Aug-5，应判为 2026-08-05
  const dec = parseAnchor("2025-12-20");
  assert.equal(extractDates("before Aug-5", dec).matches[0].iso, "2026-08-05");
});

// ── deadline 语境 ────────────────────────────────────────────────────
test("deadline：by 语境的日期进 deadlineCandidates", () => {
  const { matches, deadlineCandidates } = extractDates("please submit by 2025-07-20", WED);
  assert.equal(matches[0].tag, "deadline");
  assert.deepEqual(deadlineCandidates, ["2025-07-20"]);
});

test("deadline：纯叙述里的日期不算 deadline", () => {
  const { matches, deadlineCandidates } = extractDates("we met on 2025-07-10 and talked", WED);
  assert.equal(matches[0].tag, "date");
  assert.deepEqual(deadlineCandidates, []);
});

// ── 时刻 ─────────────────────────────────────────────────────────────
test("时刻：HH:MM / noon / EOD", () => {
  assert.equal(extractTime("at 14:30 sharp"), "14:30");
  assert.equal(extractTime("by noon"), "12:00");
  assert.equal(extractTime("by EOD"), "17:00");
  assert.equal(extractTime("no time here"), null);
});

// ── 槽位换算 ─────────────────────────────────────────────────────────
test("absolutize：相对时间换算并带时刻", () => {
  assert.equal(absolutize("by Friday EOD", WED), "by Friday EOD → 2025-07-18 17:00");
});

test("absolutize：已带绝对日期不重复换算", () => {
  assert.equal(absolutize("2025-07-20", WED), "2025-07-20");
});

test("absolutize：无日期线索原样返回", () => {
  assert.equal(absolutize("pending approval", WED), "pending approval");
});

test("absolutize：空值与空锚点安全", () => {
  assert.equal(absolutize("", WED), "");
  assert.equal(absolutize("by Friday", null), "by Friday");
});

// ── 时间窗 ───────────────────────────────────────────────────────────
test("dateWindow：单日期前后各 pad 一天", () => {
  assert.deepEqual(dateWindow("deadline is 2025-07-20", WED, 1), { from: "2025-07-19", to: "2025-07-21" });
});

test("dateWindow：多日期取 min/max 再 pad", () => {
  assert.deepEqual(dateWindow("from 2025-07-20 to 2025-07-24", WED, 1), { from: "2025-07-19", to: "2025-07-25" });
});

test("dateWindow：无日期返回 null（调用方不加过滤）", () => {
  assert.equal(dateWindow("no dates here", WED), null);
});

// ── analyze ──────────────────────────────────────────────────────────
test("analyze：一次算全锚点/线索/deadline/窗口", () => {
  const r = analyze("2025-07-16T10:00:00", "submit the report by Friday EOD", 1);
  assert.equal(r.msg_date, "2025-07-16");
  assert.equal(r.matches[0].iso, "2025-07-18");
  assert.deepEqual(r.deadline_candidates, ["2025-07-18"]);
  assert.deepEqual(r.window, { from: "2025-07-17", to: "2025-07-19" });
  assert.match(r.note, /msg_date=2025-07-16/);
});

test("analyze：时间戳不可解析返回 null", () => {
  assert.equal(analyze("garbage", "by Friday"), null);
});
