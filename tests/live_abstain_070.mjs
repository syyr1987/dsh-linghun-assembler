/**
 * 0.7.0 把握探针 · 真语料验收
 *
 * 跑 GMB Finance 里「以前判错」的 7 道 + 21 道以前判对的拒答题（对照，看会不会被搞坏）。
 *
 * 走的全是 assembler 真代码：BM25 → screenWithLlm → computeSets/decideSets → none 档探针 → 扩检索重判。
 * 唯一伪造的是 llmClient（DSH 运行时接口），转成 OpenAI 兼容 SSE。
 *
 * 用法：DEEPSEEK_API_KEY=sk-xxx node tests/live_abstain_070.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { BM25 } from "../bm25.js";
import { screenWithLlm } from "../team/screener.js";
import { computeSets, decideSets, renderBySets, extractQSlots } from "../team/judge.js";
import { probeConfidence } from "../team/confidence.js";

const ROOT = "/Coze/Drive/岚客/所有对话/主对话/GroupMemBench";
const BASE = process.env.PROBE_BASE_URL || "https://api.deepseek.com/v1";
const KEY = process.env.DEEPSEEK_API_KEY || "";
const MODEL = process.env.PROBE_MODEL || "deepseek-chat";
const K1 = Number(process.env.K1 || 6);
const K2 = Number(process.env.K2 || 36);
const THR = Number(process.env.THR || 0.9);

if (!KEY) {
  console.error("缺 DEEPSEEK_API_KEY");
  process.exit(1);
}

/* ── 伪造 llmClient：DSH 的 stream 接口 → OpenAI 兼容 SSE ── */
const modelInfo = { provider: "deepseek", model: MODEL };
const llmClient = {
  async *stream(opts) {
    const messages = [];
    if (opts.system) messages.push({ role: "system", content: opts.system });
    for (const m of opts.messages ?? []) {
      const c =
        typeof m.content === "string"
          ? m.content
          : (m.content ?? []).map((x) => x.text ?? "").join("");
      messages.push({ role: m.role, content: c });
    }
    const res = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      body: JSON.stringify({
        model: opts.model || MODEL,
        messages,
        temperature: opts.temperature ?? 0,
        max_tokens: opts.maxTokens ?? 1200,
        stream: true,
      }),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error(`LLM ${res.status}: ${t.slice(0, 200)}`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const s = line.trim();
        if (!s.startsWith("data:")) continue;
        const payload = s.slice(5).trim();
        if (payload === "[DONE]") return;
        try {
          const j = JSON.parse(payload);
          const t = j.choices?.[0]?.delta?.content ?? "";
          if (t) yield { type: "text-delta", text: t };
        } catch {
          /* 半行，忽略 */
        }
      }
    }
  },
};

/* ── 语料 ── */
const dataDir = `${ROOT}/repo/data/final/Finance`;
const cf = fs.readdirSync(dataDir).filter((f) => f.endsWith(".json"))[0];
const raw = JSON.parse(fs.readFileSync(path.join(dataDir, cf), "utf8"));
const docs = [];
for (const [proj, msgs] of Object.entries(raw)) {
  for (const m of msgs ?? []) {
    const c = String(m.content ?? "").trim();
    if (c.length < 60) continue;
    docs.push(c);
  }
}
console.error(`语料 ${docs.length} 条（${cf}）`);

/* ── 题目 ── */
const rows = fs
  .readFileSync(`${ROOT}/clean722/gmb_strict659.jsonl`, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l))
  .filter((r) => r.domain === "Finance");

const NOINFO = ["there is no information", "no information available", "not mentioned", "cannot be determined"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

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

// 以前判错的 7 道（label=1 但模型说没有）
const WRONG_BEFORE = new Set([
  "Finance__term_ambiguity_16",
  "Finance__multi_hop_11",
  "Finance__multi_hop_3",
  "Finance__term_ambiguity_1",
  "Finance__multi_hop_22",
  "Finance__term_ambiguity_33",
  "Finance__term_ambiguity_35",
]);

const prev = JSON.parse(fs.readFileSync(`${ROOT}/../semantic-layer/experiments/results/abstain_lp2_fin2.json`, "utf8"));
const labelOf = new Map(prev.records.map((r) => [r.qid, r.label]));  // 1=可答 0=拒答
const cleanIds = new Set(prev.records.map((r) => r.qid));
const abstainIds = new Set(prev.records.filter((r) => r.label === 0).map((r) => r.qid));

const picked = rows.filter((r) => cleanIds.has(r.qid));
const LIMIT = Number(process.env.LIMIT || 0);
let targets = picked.filter((r) => WRONG_BEFORE.has(r.qid) || abstainIds.has(r.qid));
if (LIMIT) targets = targets.slice(0, LIMIT);
console.error(`选题 ${targets.length} 道（错题 ${targets.filter((r) => WRONG_BEFORE.has(r.qid)).length} + 拒答对照 ${targets.filter((r) => abstainIds.has(r.qid)).length}）\n`);

/* ── 单题全链路 ── */
async function runOne(r) {
  const candidateDocs = docs.map((block) => ({
    kind: "warm",
    entry: { block, confidence: "medium", idx: 0 },
    block,
  }));
  const allTexts = candidateDocs.map((d) => d.block);
  const bm = new BM25(allTexts);
  const idxs = bm.top(r.question, K1, 0);
  let hits = idxs.map((i) => candidateDocs[i].entry);

  const maxJudge = 30;
  const floor = 0.6;
  let cands = hits.map((e, i) => ({ id: i, block: e.block, confidence: e.confidence })).slice(0, maxJudge);
  let verdicts = await screenWithLlm(llmClient, modelInfo, r.question, cands, { floor, Q: null, qHint: false, mechanical: false });
  let sets = computeSets(cands, verdicts, []);
  let mode = decideSets(sets);
  let Q = null;
  if (sets.A.length) {
    Q = await extractQSlots(llmClient, modelInfo, r.question);
    sets = computeSets(cands, verdicts, Q);
    mode = decideSets(sets);
  }

  const rec = {
    qid: r.qid,
    qtype: r.qtype,
    label: labelOf.get(r.qid) ?? null,
    wasWrong: WRONG_BEFORE.has(r.qid),
    mode1: mode,
    a1: sets.A.length,
    hit1: goldHit(r.answer, hits.map((e) => e.block).join("\n")),
    probe: null,
    mode2: null,
    a2: null,
    hit2: null,
    out: mode === "none" ? "B" : "A",
  };

  if (mode === "none" && hits.length) {
    // ── 检索侧：独立扩一轮，不看 P（该搜多深是检索设置问题）──
    let finalMode = mode;
    let finalHits = hits;
    if (K2 > K1) {
      const bm2 = new BM25(allTexts);
      const idxs2 = bm2.top(r.question, K2, 0);
      const hits2 = idxs2.map((i) => candidateDocs[i].entry);
      if (hits2.length > hits.length) {
        const cands2 = hits2.map((e, i) => ({ id: i, block: e.block, confidence: e.confidence })).slice(0, maxJudge);
        const v2 = await screenWithLlm(llmClient, modelInfo, r.question, cands2, { floor, Q, qHint: false, mechanical: false });
        let s2 = computeSets(cands2, v2, []);
        let m2 = decideSets(s2);
        if (s2.A.length) {
          const Q2 = Q ?? (await extractQSlots(llmClient, modelInfo, r.question));
          s2 = computeSets(cands2, v2, Q2);
          m2 = decideSets(s2);
        }
        rec.mode2 = m2;
        rec.a2 = s2.A.length;
        rec.hit2 = goldHit(r.answer, hits2.map((e) => e.block).join("\n"));
        if (m2 !== "none") {
          rec.out = "A";
          rec.retried = true;
          finalMode = m2;
          finalHits = hits2;
        }
      }
    }

    // ── 判定侧：最终仍是 none，探一次 P，决定拒答还是报疑 ──
    if (finalMode === "none") {
      const pr = await probeConfidence({
        baseURL: BASE,
        apiKey: KEY,
        model: MODEL,
        question: r.question,
        material: finalHits.map((e) => e.block).join("\n\n"),
        materialCap: 8000,
        timeoutMs: 30000,
      });
      rec.probe = pr ? { ok: pr.ok, p: pr.p, said: pr.said, err: pr.err } : null;
      if (pr?.ok && pr.p >= THR) {
        rec.out = "U";
        rec.unsure = true;
      }
    }
  }

  const goldHas = labelOf.get(r.qid) === 1;
  rec.goldHas = goldHas;
  // 报疑不算对也不算错——按 R-C28 单独计一档。
  rec.ok = rec.out === "U" ? "half" : (rec.out === "A") === goldHas;
  return rec;
}

const results = [];
for (const r of targets) {
  process.stderr.write(`跑 ${r.qid} ... `);
  try {
    const rec = await runOne(r);
    results.push(rec);
    process.stderr.write(`mode1=${rec.mode1} probe=${rec.probe?.p?.toFixed?.(3) ?? "-"} out=${rec.out} ${rec.ok ? "✓" : "✗"}\n`);
  } catch (e) {
    results.push({ qid: r.qid, qtype: r.qtype, err: String(e?.message ?? e).slice(0, 200) });
    process.stderr.write(`ERR ${e?.message}\n`);
  }
}

/* ── 汇总 ── */
const errs = results.filter((x) => x.err);
const good = results.filter((x) => !x.err);
const before = good.filter((x) => x.mode1 === "none" && x.wasWrong).length;
const after = good.filter((x) => x.wasWrong && x.ok).length;
const wrongTotal = good.filter((x) => x.wasWrong).length;
const ctrlOk = good.filter((x) => !x.wasWrong && x.ok).length;
const ctrlTotal = good.filter((x) => !x.wasWrong).length;

console.log("\n" + "=".repeat(78));
console.log("qid".padEnd(32), "type".padEnd(16), "gold", "mode1", "probe", "mode2", "out", "ok");
console.log("-".repeat(78));
for (const x of results) {
  if (x.err) {
    console.log(x.qid.padEnd(32), "ERR", x.err.slice(0, 40));
    continue;
  }
  console.log(
    x.qid.replace("Finance__", "").padEnd(32),
    String(x.qtype).padEnd(16),
    x.goldHas ? "有" : "无",
    x.mode1.padEnd(8),
    (x.probe?.p !== undefined && x.probe?.p !== null ? x.probe.p.toFixed(3) : "-").padEnd(7),
    String(x.mode2 ?? "-").padEnd(8),
    x.out,
    x.ok ? "✓" : "✗",
  );
}
console.log("-".repeat(78));
console.log(`以前判错的 ${wrongTotal} 道：现在对 ${after} 道（原 0 道）`);
console.log(`拒答对照 ${ctrlTotal} 道：现在对 ${ctrlOk} 道`);
console.log(`探针触发 ${good.filter((x) => x.probe?.ok).length} 次，扩检索重判 ${good.filter((x) => x.retried).length} 次，报疑 ${good.filter((x) => x.unsure).length} 次`);
if (errs.length) console.log(`出错 ${errs.length} 道`);

fs.writeFileSync(
  `${ROOT}/../semantic-layer/experiments/results/live_abstain_070.json`,
  JSON.stringify({ base: BASE, model: MODEL, k1: K1, k2: K2, thr: THR, results }, null, 2),
);
console.log(`\n结果已存 live_abstain_070.json`);
