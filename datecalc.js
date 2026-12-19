// datecalc.js — 确定性日期计算（检索链的单一真相源）
//
// 来历（2026-11-22）：此前时间换算有两份实现，各写各的：
//   ① dsh-date-calc/src/index.js 的 date_calc 工具——9 类模式 + deadline 语境识别，
//      能力最全，但它是独立工具，DSH 没有 tool_choice，模型不主动调就用不上（等于死代码）；
//   ② dsh-linghun-assembler/corpus.js 的 absolutizeFilled——5 类模式，嵌在检索返回里，
//      100% 生效但能力弱（缺 deadline 识别、缺 MM/DD/YYYY、next week 直接 +7 天）。
// 合并后只留这一份：assemble 侧 import 它做渲染换算，corpus_search 侧用它算时间窗。
// 改算法只改这里，别在调用处另写一套。
//
// 铁律：一律确定性计算，不心算（时间分辨领域 R-T06）。
//
// 已修的 bug（2026-11-22）：
//   date_calc 原版 WEEKDAYS 用「周一=0」的 ISO 风格（monday:0…sunday:6），
//   但代码拿它和 JS 的 getUTCDay()（周日=0…周六=6）相减，整体错一天。
//   实测 2025-07-16（周三）的 "by Friday" 原版算出 07-17（周四），正确是 07-18。
//   本文件统一按 getUTCDay 的 周日=0 建表。

const MONTHS = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8,
  sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

// 与 Date.prototype.getUTCDay() 对齐：周日=0 … 周六=6
const WEEKDAYS = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
  sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6,
};

// 截止语境词（date_calc 原表，保留）——出现在这些词附近的日期标 deadline
const DEADLINE_WORDS = [
  "deadline", "due", "by ", "must be completed", "expected to complete", "expected to be complete",
  "must complete", "need to submit", "submit by", "complete by", "finalize by", "confirm by",
  "send by", "finish by", "due date", "target date", "no later than", "latest", "cutoff",
  "eod", "end of day", "end of week", "eow",
];

const p2 = (n) => String(n).padStart(2, "0");

/** 时间戳 → 锚点 {y,mo,d,hh,mm}。解析不出返回 null。 */
export function parseAnchor(ts) {
  if (!ts) return null;
  const m = String(ts).match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, mo, d, hh: m[4] === undefined ? null : Number(m[4]), mm: m[5] === undefined ? null : Number(m[5]) };
}

/** 从 passage 头部的 [user=… timestamp=… msg_node=…] 行解析锚点。 */
export function parsePassageAnchor(passage) {
  const m = String(passage ?? "").match(/timestamp=(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!m) return null;
  return parseAnchor(`${m[1]}-${m[2]}-${m[3]}${m[4] !== undefined ? `T${m[4]}:${m[5]}` : ""}`);
}

export function toIso(a) {
  return `${a.y}-${p2(a.mo)}-${p2(a.d)}`;
}

export function shiftDays(a, n) {
  const t = new Date(Date.UTC(a.y, a.mo - 1, a.d) + n * 86400000);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function utcDay(a) {
  return new Date(Date.UTC(a.y, a.mo - 1, a.d)).getUTCDay();
}

function daysTo(a, wd) {
  return ((wd - utcDay(a)) % 7 + 7) % 7;
}

function isDeadlineContext(text, pos) {
  const ctx = text.slice(Math.max(0, pos - 60), pos + 60).toLowerCase();
  return DEADLINE_WORDS.some((w) => ctx.includes(w));
}

/**
 * 从正文抽取全部日期线索，按 anchor 换算成绝对日期。
 * @returns {{matches: Array<{text:string, iso:string, tag:'date'|'deadline', pos:number}>,
 *            deadlineCandidates: string[]}}
 *
 * 覆盖：YYYY-MM-DD / Month D, YYYY / MM/DD/YYYY / today|tomorrow|yesterday /
 *       in N days|weeks / this|next week / this|next|by|on|before|after + 星期 /
 *       end of week|EOW / next month / 无年份的「月-日」
 */
export function extractDates(content, anchor) {
  const matches = [];
  const seen = new Set();
  const deadlineFlags = new Set();
  if (!content || !anchor) return { matches, deadlineCandidates: [] };
  const text = String(content);

  const push = (mt, isoStr, pos) => {
    const key = `${mt.toLowerCase().trim()}|${isoStr}`;
    if (seen.has(key)) return;
    seen.add(key);
    const dl = isDeadlineContext(text, pos);
    matches.push({ text: mt.trim(), iso: isoStr, tag: dl ? "deadline" : "date", pos });
    if (dl) deadlineFlags.add(isoStr);
  };

  // 1) 绝对日期 YYYY-MM-DD
  for (const m of text.matchAll(/(\d{4})-(\d{1,2})-(\d{1,2})/g)) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
      push(m[0], toIso({ y, mo, d }), m.index);
    }
  }
  // 2) Month D, YYYY / Month D
  for (const m of text.matchAll(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?[\s\-‑–—]+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/gi
  )) {
    const mon = MONTHS[m[1].toLowerCase().replace(/\.$/, "")];
    const d = Number(m[2]);
    if (!mon || d < 1 || d > 31) continue;
    let y;
    if (m[3]) {
      y = Number(m[3]);
    } else {
      // 无年份：按锚点年补；若算出的日子比锚点早 30 天以上，判为跨年
      y = anchor.y;
      const cand = Date.UTC(y, mon - 1, d);
      const anch = Date.UTC(anchor.y, anchor.mo - 1, anchor.d);
      if (cand < anch - 30 * 86400000) y += 1;
    }
    const dt = new Date(Date.UTC(y, mon - 1, d));
    if (dt.getUTCMonth() === mon - 1 && dt.getUTCDate() === d) push(m[0], toIso({ y, mo: mon, d }), m.index);
  }
  // 3) MM/DD/YYYY
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    const mo = Number(m[1]), d = Number(m[2]), y = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) push(m[0], toIso({ y, mo, d }), m.index);
  }
  // 4) today / tomorrow / yesterday
  for (const [pat, delta] of [
    [/\btoday\b/gi, 0], [/\btomorrow\b/gi, 1], [/\byesterday\b/gi, -1],
    [/\bday after tomorrow\b/gi, 2], [/\b(last night)\b/gi, -1],
  ]) {
    for (const m of text.matchAll(pat)) push(m[0], toIso(shiftDays(anchor, delta)), m.index);
  }
  // 5) in N days / in N weeks
  for (const m of text.matchAll(/\bin\s+(\d{1,3})\s*(day|days|week|weeks)\b/gi)) {
    const n = Number(m[1]) * (/^week/i.test(m[2]) ? 7 : 1);
    push(m[0], toIso(shiftDays(anchor, n)), m.index);
  }
  // 6) this week / next week → 周五（周内工作日锚，语料里 "end of week" 的默认所指）
  for (const m of text.matchAll(/\b(this|next)\s+week\b/gi)) {
    const toFri = daysTo(anchor, 5);
    const delta = /^next/i.test(m[1]) ? toFri + 7 : toFri;
    push(m[0], toIso(shiftDays(anchor, delta)), m.index);
  }
  // 7) this|next|by|on|before|after + 星期
  //    by/on/before：取 >= 锚点当天的最近一个（锚点本身是那天就取当天）——R-T05
  //    after：严格晚于（锚点本身是那天就 +7）
  //    next：下一个（>= 锚点当天的那个，锚点本身是那天就 +7）
  for (const m of text.matchAll(
    /\b(next|this|by|on|before|after|until|till)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\b/gi
  )) {
    const wd = WEEKDAYS[m[2].toLowerCase()];
    if (wd === undefined) continue;
    const prefix = m[1].toLowerCase();
    let delta = daysTo(anchor, wd);
    if (prefix === "next" || prefix === "after") {
      if (delta === 0) delta = 7;
      else if (prefix === "next") delta += 7;
    }
    push(m[0], toIso(shiftDays(anchor, delta)), m.index);
  }
  // 8) end of week / EOW
  for (const m of text.matchAll(/\b(end\s+of\s+(?:this\s+)?week|eow)\b/gi)) {
    push(m[0], toIso(shiftDays(anchor, daysTo(anchor, 5))), m.index);
  }
  // 9) next month → 下月 1 日
  for (const m of text.matchAll(/\bnext\s+month\b/gi)) {
    const mo = anchor.mo === 12 ? 1 : anchor.mo + 1;
    const y = anchor.mo === 12 ? anchor.y + 1 : anchor.y;
    push(m[0], toIso({ y, mo, d: 1 }), m.index);
  }

  matches.sort((a, b) => a.pos - b.pos);
  return { matches, deadlineCandidates: [...deadlineFlags].sort() };
}

/** 时刻：HH:MM > noon > EOD（17:00）。解析不出返回 null。 */
export function extractTime(text) {
  const low = String(text ?? "").toLowerCase();
  const hm = low.match(/\b(\d{1,2}):(\d{2})\b/);
  if (hm && Number(hm[1]) < 24 && Number(hm[2]) < 60) return `${p2(Number(hm[1]))}:${hm[2]}`;
  if (/\b(noon|midday)\b/.test(low)) return "12:00";
  if (/\b(eod|end of day|evening)\b/.test(low)) return "17:00";
  return null;
}

/**
 * 槽位值就地换算：值里的相对时间按 anchor 换成绝对日期。
 * 已带绝对日期的不重复换算；换算不出原样返回。
 * 返回 "原值 → YYYY-MM-DD[ HH:MM]"，未命中返回原值。
 */
export function absolutize(value, anchor) {
  const raw = String(value ?? "").trim();
  if (!raw || !anchor) return raw;
  if (/\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/.test(raw)) return raw;

  const { matches } = extractDates(raw, anchor);
  if (!matches.length) return raw;
  // 取第一处日期线索（槽位值通常只表达一个时间点）
  const first = matches[0];
  const time = extractTime(raw);
  return `${raw} → ${first.iso}${time ? ` ${time}` : ""}`;
}

/**
 * 内容里的日期线索 → 检索时间窗。
 * 只有一处日期时，窗口取该日前后 pad 天；多处时取 min/max 再各 pad。
 * 没有任何日期线索返回 null（调用方据此不加时间过滤）。
 * @param {number} pad 天数容差，默认 1（同日/跨午夜边界的消息都留进来）
 */
export function dateWindow(content, anchor, pad = 1) {
  if (!content || !anchor) return null;
  const { matches } = extractDates(content, anchor);
  if (!matches.length) return null;
  const days = matches.map((m) => {
    const [y, mo, d] = m.iso.split("-").map(Number);
    return Date.UTC(y, mo - 1, d) / 86400000;
  });
  const lo = Math.min(...days) - pad;
  const hi = Math.max(...days) + pad;
  const fmt = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
  return { from: fmt(lo), to: fmt(hi) };
}

/** 单条消息（msg 的 timestamp + 正文）一次性算全：锚点日 / 全部线索 / deadline 候选 / 时间窗。 */
export function analyze(timestamp, content, pad = 1) {
  const anchor = parseAnchor(timestamp);
  if (!anchor) return null;
  const { matches, deadlineCandidates } = extractDates(content, anchor);
  return {
    msg_date: toIso(anchor),
    matches,
    deadline_candidates: deadlineCandidates,
    window: dateWindow(content, anchor, pad),
    note: [
      `msg_date=${toIso(anchor)}`,
      ...matches.map((m) => `${JSON.stringify(m.text)}->${m.iso}(${m.tag})`),
      `deadline_candidates=${deadlineCandidates.length ? deadlineCandidates.join(",") : "none"}`,
    ].join("; "),
  };
}
