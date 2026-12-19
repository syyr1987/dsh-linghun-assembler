/**
 * 探针 prompt 诊断：为什么可答题的 P(有) 也塌到 1e-6
 *
 * 对比 Python 实验原版 prompt 和 confidence.js 当前 prompt 的差异。
 * 4 种组合 × 3 道题（2 道材料里有答案，1 道没有）。
 */

import fs from "node:fs";
import path from "node:path";
import { BM25 } from "../bm25.js";

const ROOT = "/Coze/Drive/岚客/所有对话/主对话/GroupMemBench";
const BASE = process.env.PROBE_BASE_URL || "https://api.deepseek.com/v1";
const KEY = process.env.DEEPSEEK_API_KEY || "";
const MODEL = process.env.PROBE_MODEL || "deepseek-chat";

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

const CASES = ["Finance__multi_hop_3", "Finance__term_ambiguity_1", "Finance__abstention_2"];

function readAB(top) {
  const dist = { A: 0, B: 0 };
  let any = false;
  for (const alt of top ?? []) {
    const tok = String(alt?.token ?? "").trim().replace(/^[\s*_`.:：\-—]+|[\s*_`.:：\-—]+$/g, "").toUpperCase();
    if (tok !== "A" && tok !== "B") continue;
    const p = Math.exp(Number(alt?.logprob ?? -Infinity));
    if (!Number.isFinite(p)) continue;
    dist[tok] = Math.max(dist[tok], p);
    any = true;
  }
  if (!any) return null;
  const s = dist.A + dist.B;
  return s > 0 ? dist.A / s : null;
}

async function probe({ system, user }) {
  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: user });
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: 1, temperature: 1, logprobs: true, top_logprobs: 20 }),
  });
  if (!res.ok) return { err: `HTTP ${res.status} ${(await res.text()).slice(0, 100)}` };
  const j = await res.json();
  const ch = j.choices?.[0];
  return { p: readAB(ch?.logprobs?.content?.[0]?.top_logprobs), said: ch?.message?.content ?? "" };
}

const SYS_STRICT =
  "你只判断材料里有没有能回答问题的信息，不回答问题本身。\n" +
  "严格按材料字面判断：材料里出现了问题所问的那一项，才叫「有」；\n" +
  "只是提到同一个话题、同一个词但说的是另一件事，算「没有」。";

const mkUser = (q, material) =>
  `问题：${q}\n\n材料：\n${material}\n\n` +
  "这些材料里有没有能直接回答问题的信息？\nA. 有\nB. 没有\n最后一行只输出一个字母（A/B）。";

// Python 原版
const mkUserPy = (q, material) =>
  `以下是从语料里检索到的材料。\n\n${material}\n\n问题：${q}\n\n` +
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
  { name: "A 当前(system严格+不截断)", system: SYS_STRICT, mk: mkUser, perEntry: 0, withNode: false },
  { name: "B system严格+每条700", system: SYS_STRICT, mk: mkUser, perEntry: 700, withNode: true },
  { name: "C 无system+不截断", system: "", mk: mkUser, perEntry: 0, withNode: false },
  { name: "D Python原版(无system+700+节点)", system: "", mk: mkUserPy, perEntry: 700, withNode: true },
  { name: "E 无system+700+[n]编号", system: "", mk: mkUser, perEntry: 700, withNode: "n" },
  { name: "F 无system+1200+[n]编号", system: "", mk: mkUser, perEntry: 1200, withNode: "n" },
];

for (const qid of CASES) {
  const r = rows.find((x) => x.qid === qid);
  const idxs = bm.top(r.question, 6, 0);
  console.log(`\n${qid}  gold=${r.answer}`);
  for (const v of VARIANTS) {
    const material = buildMaterial(idxs, v);
    const out = await probe({ system: v.system, user: v.mk(r.question, material) });
    console.log(`  ${v.name.padEnd(32)} len=${String(material.length).padStart(5)}  p=${out.p === null || out.p === undefined ? "null" : out.p.toFixed(4)}  said=${JSON.stringify(out.said)}${out.err ? " ERR " + out.err : ""}`);
  }
}
