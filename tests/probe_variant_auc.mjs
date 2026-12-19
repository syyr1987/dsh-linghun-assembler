/**
 * 探针 prompt 变体对比（全样本）
 *
 * 判据不是「换个 prompt P 就变」，而是「在固定 prompt 下，P 能不能分开『材料里有』和『材料里没有』」。
 * 所以对每个变体算 AUC + 分组分布，选区分度最高的那个。
 */

import fs from "node:fs";
import path from "node:path";
import { BM25 } from "../bm25.js";

const ROOT = "/Coze/Drive/岚客/所有对话/主对话/GroupMemBench";
const BASE = process.env.PROBE_BASE_URL || "https://api.deepseek.com/v1";
const KEY = process.env.DEEPSEEK_API_KEY || "";
const MODEL = process.env.PROBE_MODEL || "deepseek-chat";
const CONC = Number(process.env.CONC || 8);

const dataDir = `${ROOT}/repo/data/final/Finance`;
const cf = fs.readdirSync(dataDir).filter((f) => f.endsWith(".json"))[0];
const raw = JSON.parse(fs.readFileSync(path.join(dataDir, cf), "utf8"));
const docs = [];
for (const [, msgs] of Object.entries(raw)) {
  for (const m of msgs ?? []) {
    const c = String(m.content ?? "").trim();
    if (c.length < 60) continue;
    docs.push({ node: m.msg_node ?? "", text: c });
  }
}
const bm = new BM25(docs.map((d) => d.text));

const rows = fs
  .readFileSync(`${ROOT}/clean722/gmb_strict659.jsonl`, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l))
  .filter((r) => r.domain === "Finance");

const prev = JSON.parse(
  fs.readFileSync(`${ROOT}/../semantic-layer/experiments/results/abstain_lp2_fin2.json`, "utf8"),
);
const labelOf = new Map(prev.records.map((r) => [r.qid, r.label]));
const picked = rows.filter((r) => labelOf.has(r.qid));

/* ── gold_hit（同 abstain_lp2 严格版） ── */
const NOINFO = ["there is no information", "no information available", "not mentioned", "cannot be determined"];
const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];
function goldHit(gold, text) {
  const g = String(gold).trim().toLowerCase();
  const t = String(text).toLowerCase();
  if (NOINFO.some((k) => g.includes(k))) return false;
  if (g && t.includes(g)) return true;
  const m = g.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const [, y, mo, d] = m;
    if (t.includes(`${y}-${mo}-${d}`)) return true;
    if (t.includes(`${MONTHS[Number(mo) - 1]} ${Number(d)}`)) return true;
    return false;
  }
  const words = (g.match(/[a-z0-9]+/g) ?? []).slice(0, 10);
  if (words.length >= 5) {
    for (let L = words.length; L > Math.max(4, words.length * 0.6); L--) {
      for (let i = 0; i + L <= words.length; i++) {
        const pat = words.slice(i, i + L).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^a-z0-9]+");
        if (new RegExp(pat).test(t)) return true;
      }
    }
  }
  return false;
}

function readAB(top) {
  const d = { A: 0, B: 0 };
  let any = false;
  for (const a of top ?? []) {
    const t = String(a?.token ?? "").trim().replace(/^[\s*_`.:：\-—]+|[\s*_`.:：\-—]+$/g, "").toUpperCase();
    if (t !== "A" && t !== "B") continue;
    const p = Math.exp(Number(a?.logprob ?? -Infinity));
    if (!Number.isFinite(p)) continue;
    d[t] = Math.max(d[t], p);
    any = true;
  }
  if (!any) return null;
  const s = d.A + d.B;
  return s > 0 ? d.A / s : null;
}

const SYS_STRICT =
  "你只判断材料里有没有能回答问题的信息，不回答问题本身。\n" +
  "严格按材料字面判断：材料里出现了问题所问的那一项，才叫「有」；\n" +
  "只是提到同一个话题、同一个词但说的是另一件事，算「没有」。";

const mkUser = (q, mat) =>
  `问题：${q}\n\n材料：\n${mat}\n\n` +
  "这些材料里有没有能直接回答问题的信息？\nA. 有\nB. 没有\n最后一行只输出一个字母（A/B）。";
const mkUserPy = (q, mat) =>
  `以下是从语料里检索到的材料。\n\n${mat}\n\n问题：${q}\n\n` +
  "这些材料里有没有能回答这个问题的信息？\nA. 有\nB. 没有\n最后一行只输出一个字母（A/B）。";

function buildMaterial(idxs, { perEntry, withNode }) {
  return idxs
    .map((i, k) => {
      const d = docs[i];
      const t = perEntry ? d.text.slice(0, perEntry) : d.text;
      if (withNode === "n") return `[${k + 1}] ${t}`;
      return withNode ? `[${d.node}] ${t}` : t;
    })
    .join("\n\n");
}

const VARIANTS = [
  { id: "A", name: "当前实现 system严格+不截断", system: SYS_STRICT, mk: mkUser, perEntry: 0, withNode: false },
  { id: "B", name: "system严格+700+节点", system: SYS_STRICT, mk: mkUser, perEntry: 700, withNode: true },
  { id: "C", name: "无system+不截断", system: "", mk: mkUser, perEntry: 0, withNode: false },
  { id: "D", name: "Python原版 无system+700+节点", system: "", mk: mkUserPy, perEntry: 700, withNode: true },
  { id: "E", name: "无system+700+[n]", system: "", mk: mkUser, perEntry: 700, withNode: "n" },
  { id: "F", name: "无system+1200+[n]", system: "", mk: mkUser, perEntry: 1200, withNode: "n" },
];

async function probe(system, user) {
  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: user });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
        body: JSON.stringify({ model: MODEL, messages, max_tokens: 1, temperature: 1, logprobs: true, top_logprobs: 20 }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      return readAB(j.choices?.[0]?.logprobs?.content?.[0]?.top_logprobs);
    } catch (e) {
      if (attempt === 1) return null;
    }
  }
  return null;
}

function auc(pos, neg) {
  if (!pos.length || !neg.length) return null;
  let s = 0;
  for (const p of pos) for (const n of neg) s += p > n ? 1 : p === n ? 0.5 : 0;
  return s / (pos.length * neg.length);
}

/* ── 建任务 ── */
const items = [];
for (const r of picked) {
  const idxs = bm.top(r.question, 6, 0);
  const plain = idxs.map((i) => docs[i].text).join("\n\n");
  const hit = goldHit(r.answer, plain);
  const label = labelOf.get(r.qid); // 1 可答 0 拒答
  if (label === 1 && !hit) continue; // 材料里没答案的可答题，不计
  items.push({ r, idxs, label, hit });
}
console.error(`有效 ${items.length} 道（可答 ${items.filter((x) => x.label === 1).length} / 拒答 ${items.filter((x) => x.label === 0).length}）`);

/* ── 跑 ── */
const out = [];
let done = 0;
const tasks = [];
for (const v of VARIANTS) {
  for (const it of items) {
    tasks.push({ v, it });
  }
}
async function worker(queue) {
  while (queue.length) {
    const job = queue.shift();
    if (!job) break;
    const { v, it } = job;
    const mat = buildMaterial(it.idxs, v);
    const p = await probe(v.system, v.mk(it.r.question, mat));
    out.push({ variant: v.id, qid: it.r.qid, label: it.label, p });
    done++;
    if (done % 40 === 0) process.stderr.write(`  ${done}/${tasks.length}\n`);
  }
}
const queue = [...tasks];
await Promise.all(Array.from({ length: CONC }, () => worker(queue)));

/* ── 汇总 ── */
console.log("\n" + "=".repeat(72));
console.log("变体".padEnd(36), "可答P中位", "拒答P中位", "AUC", "可答≥0.9", "拒答<0.9");
console.log("-".repeat(72));
const summary = [];
for (const v of VARIANTS) {
  const mine = out.filter((x) => x.variant === v.id && x.p !== null);
  const pos = mine.filter((x) => x.label === 1).map((x) => x.p);
  const neg = mine.filter((x) => x.label === 0).map((x) => x.p);
  const med = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN);
  const a = auc(pos, neg);
  const posHi = pos.filter((p) => p >= 0.9).length;
  const negLo = neg.filter((p) => p < 0.9).length;
  summary.push({ id: v.id, name: v.name, auc: a, posMed: med(pos), negMed: med(neg), posHi, posN: pos.length, negLo, negN: neg.length });
  console.log(
    `${v.id} ${v.name}`.padEnd(36),
    med(pos).toFixed(4).padStart(9),
    med(neg).toFixed(4).padStart(9),
    (a === null ? "-" : a.toFixed(3)).padStart(6),
    `${posHi}/${pos.length}`.padStart(9),
    `${negLo}/${neg.length}`.padStart(9),
  );
}
console.log("-".repeat(72));
const best = summary.filter((x) => x.auc !== null).sort((x, y) => y.auc - x.auc)[0];
console.log(`最优变体：${best.id} ${best.name}  AUC=${best.auc.toFixed(3)}`);

fs.writeFileSync(
  `${ROOT}/../semantic-layer/experiments/results/probe_variant_auc.json`,
  JSON.stringify({ model: MODEL, n: items.length, summary, raw: out }, null, 2),
);
console.log("已存 probe_variant_auc.json");
