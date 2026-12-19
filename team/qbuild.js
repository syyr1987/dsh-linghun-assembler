/**
 * Q 生成器（组装侧，2026-11-06）
 *
 * 作用：从问题文本算出 Q（问题要求的谓词集合），供 setjudge.js 做集合判定。
 *
 * 为什么组装侧要自己算一份，不直接调 Python：
 * 字典层（build_router_dict_v4.py）跑在离线评测里，线上链路是 Node。
 * 跨语言调 Python 进程不现实。所以字典把「词 → 概念 → 槽」导成数据
 * （router_dict_v4.json 的 q_interface 字段），这边按数据跑同一套规则。
 *
 * 第一版只做「扫词表取最高 strategy」，对拍只有 58.3%——差在三个机制上：
 *   ① 焦点区加权（疑问词后面的才是「问什么」，定语里的词不算）
 *   ② L0 聚合（先定问哪一类，再在类内选子类，不是按 strategy 硬取最高）
 *   ③ 人称加成（person 类要加权，不然被多子类的 L0 累加压掉）
 * 补上这三条再对拍。语法层的短路规则（first_person / 日期格式）暂不搬，
 * 看补完这三条能到多少，不够再说。
 *
 * 后续演进：补语法短路 → 93.8%，补上下文取义 → 98.1%，
 * 补归一化（方言 + 同义，规则由字典导出）→ 100%（659/659）。
 * 归一化是必须的：两侧不看同一份文本，任何匹配机制都会分叉。
 */
import { readFileSync } from "node:fs";

/** 缓存：词表编译一次，别每道题重新构造正则。 */
let _cache = null;

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 疑问焦点区：问的到底是什么。
 *  「What approach is the team using for regulatory requirements assessment?」
 *  焦点是 approach，requirements 只是修饰 assessment 的定语。 */
const FOCUS_HEAD = new RegExp(
  "\\b(?:what|which|who|whom|whose|how many|how much)\\b" +
    "\\s+(?:is|are|was|were|does|do|did|will|would|has|have|should|can)?\\s*" +
    "(.{0,80})",
  "i"
);
const FOCUS_TAIL = new RegExp(
  "\\b(?:for|in|during|of|to|that|when|after|before|under|regarding" +
    "|from|on|at|by|with|about)\\b",
  "i"
);

export function extractFocus(q) {
  const m = FOCUS_HEAD.exec(String(q ?? ""));
  if (!m) return "";
  let seg = m[1] ?? "";
  const cut = FOCUS_TAIL.exec(seg);
  if (cut) seg = seg.slice(0, cut.index);
  return seg.trim().toLowerCase();
}

/**
 * 加载 q_interface 并编译成匹配器。
 * @param {object|string} src q_interface 对象，或 router_dict_v4.json 的路径
 */
export function loadQInterface(src) {
  let iface = src;
  if (typeof src === "string") {
    const doc = JSON.parse(readFileSync(src, "utf8"));
    iface = doc?.q_interface ?? doc;
  }
  const w2c = iface?.word_to_concept ?? {};
  const matchers = Object.keys(w2c)
    .map((w) => ({
      word: w,
      concept: w2c[w],
      re: new RegExp(`\\b${esc(w)}\\b`, "i"),
      reFocus: new RegExp(`\\b${esc(w)}\\b`, "i"),
    }))
    // 长词优先：先匹配 "due date" 再匹配 "date"，否则短词会把长词吃掉
    .sort((a, b) => b.word.length - a.word.length);
  // 语法层规则编译一次。只有指向概念的 16 条会被导出（其余 21 条只贡献
  // cross_doc/maybe_absent，不决定「问什么」）。
  const syntaxRules = (iface?.syntax_rules ?? []).map((r) => ({
    ...r,
    reAny: (r.any ?? []).map((p) => new RegExp(p, "i")),
    reAll: (r.all ?? []).map((p) => new RegExp(p, "i")),
    reNone: (r.none ?? []).map((p) => new RegExp(p, "i")),
  }));
  // 上下文取义：多组条件，每组至少命中一个才算命中。
  // 这里的 en 是**正则**（含 [...] 和 {n,m}），不能 escape，否则全失效。
  const groupConcepts = (iface?.all_groups_concepts ?? []).map((c) => ({
    ...c,
    compiled: (c.groups ?? []).map((g) => ({
      zh: g.zh ?? [],
      en: (g.en ?? []).map((p) => new RegExp(p, "i")),
    })),
  }));
  // 归一化规则（2026-11-06）：方言 + 同义。
  // 为什么组装侧也要跑：字典层是 normalize 过的，这边不归一就两侧看不同文本——
  // "boundary conditions" 在这边还是原样，歧义词表里的 \bedge case 命中不了，
  // contextual_sense 整条链路失效，同一道题两侧判出不同的 Q。
  // 导出的是规则不是结果：两侧跑同一套替换才叫对齐。
  // 编译失败不炸——少一条归一规则只是退化，不该让整题建不出 Q。
  const compile = (re, flags) => {
    try { return new RegExp(re, (flags ?? "") + "g"); } catch { return null; }
  };
  const dialectRules = (iface?.dialect_rules ?? [])
    .map((r) => ({ kind: r.kind, re: compile(r.re, r.flags), rep: r.rep ?? "" }))
    .filter((r) => r.re);
  const synonymGroups = (iface?.synonym_groups ?? [])
    .map((g) => ({ id: g.id, canonical: g.canonical, scope: g.scope,
                   re: compile(g.re, g.flags) }))
    .filter((g) => g.re);
  return { iface, matchers, syntaxRules, groupConcepts, dialectRules, synonymGroups };
}

/** 拿缓存；传入路径或对象时重建。 */
export function getQInterface(src) {
  if (!src && _cache) return _cache;
  _cache = loadQInterface(src);
  return _cache;
}

/**
 * 归一化：方言 → 标准形式，同义变体 → 规范形式。
 *
 * 顺序照字典层原样：先方言（非标表达先正过来），再同义（正过来之后再合成规范形式）。
 * 反了会漏——方言替换出来的词可能正好是同义组的变体。
 *
 * @returns {{text:string, trace:string[]}} trace 是命中的同义组 id。
 *   归一是**表达层**的事，但「这题的用词和规范说法不一致」本身是个属性
 *   （GMB 的 term_ambiguity 就是它），不能归一完就丢掉，所以留痕。
 *   注意：归一只解决同物异名，不解决指称——"edge case" 归一后依然
 *   要靠上下文确定指哪一条，那是 contextual_sense 的活，跟这里不冲突。
 */
export function normalize(text, ctx) {
  const { dialectRules = [], synonymGroups = [] } = ctx ?? getQInterface();
  let t = String(text ?? "");
  const trace = [];
  for (const r of dialectRules) t = t.replace(r.re, r.rep);
  for (const g of synonymGroups) {
    g.re.lastIndex = 0;                 // 带 g 的 test 会移动 lastIndex，先复位
    if (!g.re.test(t)) continue;
    trace.push(g.id);
    t = t.replace(g.re, g.canonical);
  }
  return { text: t, trace };
}

/**
 * 从问题算出 Q。
 *
 * @param {string} question
 * @param {{iface:object, matchers:Array}} ctx getQInterface 的返回值
 * @returns {{ask:Array, anchor:Array, guard:Array, size:number}}
 */
export function buildQ(question, ctx) {
  const raw = String(question ?? "");
  if (!raw.trim()) return { ask: [], anchor: [], guard: [], size: 0 };
  const loaded = ctx ?? getQInterface();
  const { iface, matchers } = loaded;
  // 归一必须发生在一切匹配之前：语法规则、歧义词、词表全都在归一后的文本上跑。
  const norm = normalize(raw, loaded);
  const q = norm.text;
  const meta = iface?.concept_meta ?? {};
  const focus = extractFocus(q);
  const focusWeight = Number(iface?.focus_weight ?? 2.0);
  const personBoost = Number(iface?.person_boost ?? 1.6);
  const l0Priority = iface?.l0_priority ?? {};

  const taken = [];              // 已命中的字符区间，防短词重复计分
  const hits = new Map();        // concept -> 分数
  const mods = new Set();
  let sc = null;                 // 语法短路：[l0, l1]
  const structWeight = Number(iface?.struct_weight ?? 3.0);

  // ① 语法层：指向概念的规则命中给结构权重，比词义硬。
  //    「句首 when」这类是语法事实，不靠词义推断。
  for (const r of ctx?.syntaxRules ?? []) {
    if (r.reNone.some((re) => re.test(q))) continue;
    const okAll = r.reAll.length > 0 && r.reAll.every((re) => re.test(q));
    const okAny = r.reAny.some((re) => re.test(q));
    if (!(okAll || okAny)) continue;
    if (r.short_circuit && !sc && r.points_to) sc = r.points_to;
    if (r.points_to) {
      const cid = r.points_to[1];
      hits.set(cid, (hits.get(cid) ?? 0) + structWeight);
    }
  }

  // ①b 上下文取义：歧义词 + 上下文限定语，两组都命中才算。
  //     单看词不够，要看词在什么语境里——这就是「通过上下文判断」的机制。
  for (const c of ctx?.groupConcepts ?? []) {
    const all = c.compiled.every(
      (g) => g.zh.some((w) => q.includes(w)) || g.en.some((re) => re.test(q))
    );
    if (all) hits.set(c.id, (hits.get(c.id) ?? 0) + structWeight);
  }

  // ② 词表层
  for (const m of matchers) {
    const hit = m.re.exec(q);
    if (!hit) continue;
    const s = hit.index;
    const e = s + hit[0].length;
    // ⚠️ 不做区间去重（2026-11-06 实测后定的）。
    // 字典层对每个词独立 re.search 累加，同一处文本被多个词覆盖时会重复计分——
    // "the name of" 和 "name of" 各算 1.0，mention 拿 2.0，才压得过 definition 的 1.0。
    // 这边若按区间去重（长词优先、短词跳过），mention 只剩 1.0，平局按字典序
    // 输给 definition，问「谁」的题被判成「问定义」。
    // 去重本身更干净，但会让两侧判定分叉；要改就两侧一起改，不能只改一侧。
    const md = meta[m.concept] ?? {};
    // focus_only：定位语只有出现在焦点区才算「问什么」，不在焦点区就是背景
    const inFocus = focus ? m.reFocus.test(focus) : false;
    if (md.focus_only && !inFocus) continue;
    const w = (inFocus ? focusWeight : 1.0) * Number(md.weight ?? 1.0);
    hits.set(m.concept, (hits.get(m.concept) ?? 0) + w);
    for (const x of md.modifiers ?? []) mods.add(x);
  }

  if (!hits.size) return { ask: [], anchor: [], guard: [...mods], size: 0, normTrace: norm.trace };

  const slotOf = (cid) => {
    const st = meta[cid]?.strategy ?? null;
    if (!st) return null;
    return { slot: st, concept: cid, label: iface?.strategy_label?.[st] ?? "",
             score: round2(hits.get(cid) ?? 0) };
  };

  // ③ 第一人称短路：语法事实，不参与分数竞争。
  //    没有任何词义信号能推翻「我问的是我自己的事」。
  //    不短路会怎样：person 只有 1 个子类，cognition 有 6 个，
  //    L0 求和时多子类天然占优，确定的人称被压掉。
  if (hits.has("first_person")) {
    const a = slotOf("first_person");
    if (a) return { ask: [a], anchor: [], guard: [...mods], size: 1, normTrace: norm.trace };
  }

  // ④ 语法短路：句首疑问词 / 句中日期格式，看到就成立
  if (sc) {
    const a = slotOf(sc[1]);
    if (a) {
      a.score = round2(structWeight);
      return { ask: [a], anchor: [], guard: [...mods], size: 1, normTrace: norm.trace };
    }
  }

  // hop 不参与「问什么」：它是结构属性，不是答案类型。只有语义层完全没信号时才退回它。
  const sem = new Map([...hits].filter(([cid]) => (meta[cid]?.l0 ?? "hop") !== "hop"));
  const use = sem.size ? sem : hits;

  // L0 聚合：先定「问哪一类」，再在类内选子类。
  // 不这么做就会按 strategy 硬取最高——「问数值」被判成「问日期」，
  // 因为日期词更多。L0 聚合让同类词先合流，再比类与类。
  const l0Score = new Map();
  for (const [cid, val] of use) {
    const l0 = meta[cid]?.l0 ?? "hop";
    const boost = l0 === "person" ? personBoost : 1.0;
    l0Score.set(l0, (l0Score.get(l0) ?? 0) + val * boost);
  }
  const bestL0 = [...l0Score.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const pa = Number(l0Priority[a[0]] ?? 99);
    const pb = Number(l0Priority[b[0]] ?? 99);
    if (pa !== pb) return pa - pb;
    return String(a[0]) < String(b[0]) ? 1 : String(a[0]) > String(b[0]) ? -1 : 0;
  })[0][0];

  const inL0 = [...use.entries()].filter(([cid]) => (meta[cid]?.l0 ?? "hop") === bestL0);
  // 平局取字典序**最大**——对齐字典层的 max(sub.items(), key=(score, id))。
  // 反过来（取最小）会让 mention/accuracy 这种同分同 L0 的兄弟概念判反：
  // 「What is the name of the backup transport vendor」两边都是 2.0，
  // 字典层取 mention（问谁），升序取 accuracy（问精确值）——问的是人，取小的就错了。
  const [topConcept, topScore] = inL0.sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return String(b[0]) < String(a[0]) ? -1 : String(b[0]) > String(a[0]) ? 1 : 0;
  })[0];

  const topStrategy = meta[topConcept]?.strategy ?? null;
  const label = topStrategy ? iface?.strategy_label?.[topStrategy] ?? "" : "";
  const ask = topStrategy
    ? [{ slot: topStrategy, concept: topConcept, label, score: round2(topScore) }]
    : [];

  // anchor：其他 L0 里信号最强的子概念（定位语，用于扩 C），最多 3 个
  const seenL0 = new Set([bestL0]);
  const anchor = [];
  for (const [cid, val] of [...use.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))) {
    const l0 = meta[cid]?.l0 ?? "hop";
    if (seenL0.has(l0) || val < Number(iface?.attr_min ?? 2.0)) continue;
    seenL0.add(l0);
    anchor.push({ slot: meta[cid]?.strategy ?? cid, concept: cid, label: meta[cid]?.strategy ? iface?.strategy_label?.[meta[cid].strategy] ?? "" : "", score: round2(val) });
    if (anchor.length >= 3) break;
  }
  return { ask, anchor, guard: [...mods], size: ask.length, normTrace: norm.trace };
}

const round2 = (x) => Math.round(Number(x) * 100) / 100;
