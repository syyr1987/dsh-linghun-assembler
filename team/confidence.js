// 把握探针（外挂元认知，2026-12-07）
//
// 背景：DSH 宿主的 llm 服务不暴露 logprobs（GenerateOptions / StreamChunk 都没有该字段，
// 全库搜 logprob 零命中）。采样替代也不成立——n=3 全一致的真实把握下界只有 0.438，
// n=20 才 0.839，要判 0.90 阈值得采 50 次，成本两个数量级。所以唯一路径是自己直连。
//
// 定位：只在「集合判定出 none（一条断言都没判出来）」时被调用，用来区分两种 none：
//   · 确定材料里没有 → 把握高 → 直接拒，不发材料
//   · 我没读出来     → 把握低 → 值得扩检索再试一次
// 这个区分靠模型自报做不到（DECISIONS 27：置信度是常数，不随对错变），只能外部读 logprob。
//
// 实证（DECISIONS 28，Finance 49 道材料审计后的干净样本）：
//   P(有) >= 0.90 的 39 道，判断 100% 正确 → 高把握可直接信
//   P(有) <  0.90 的 10 道，第一轮只有 50% 正确；扩到 top-25 重判后 9/10 正确
//   合计 89.8% → 98.0%，零倒退，只有 20% 的题触发二次检索。
//
// 纪律：不配置就完全不启用（返回 null），既有部署行为一字不变。

// 探针不给 system。
//
// 2026-12-08 实测（GMB Finance 70 道，6 个 prompt 变体对比 AUC）：
//   加了 system 严格约束（"只是提到同一个话题…算没有"）→ AUC 0.875，可答 3/42 判为「有」
//   去掉 system                                        → AUC 0.936，可答 27/49 判为「有」
//   拒答组两种写法都是 21/21 判为「没有」，不受影响
// 那句约束把可答题的 P 压到 1e-6，等于把信号掐死。删掉。

const PROBE_USER = (question, material) =>
  `问题：${question}\n\n` +
  `材料：\n${material}\n\n` +
  "这些材料里有没有能直接回答问题的信息？\n" +
  "A. 有\n" +
  "B. 没有\n" +
  "最后一行只输出一个字母（A/B）。";

/**
 * 从 top_logprobs 里取 A/B 两路的概率，归一化后返回 P(A)。
 * 只认单字母 token；模型可能输出 "A"、 " A"、 "**A**"，统一剥壳。
 */
function readAB(top) {
  const dist = { A: 0, B: 0 };
  let any = false;
  for (const alt of top ?? []) {
    const tok = String(alt?.token ?? "")
      .trim()
      .replace(/^[\s*_`.:：\-—]+|[\s*_`.:：\-—]+$/g, "")
      .toUpperCase();
    if (tok !== "A" && tok !== "B") continue;
    const p = Math.exp(Number(alt?.logprob ?? -Infinity));
    if (!Number.isFinite(p)) continue;
    dist[tok] = Math.max(dist[tok], p);
    any = true;
  }
  if (!any) return null;
  const s = dist.A + dist.B;
  if (!(s > 0)) return null;
  return dist.A / s;
}

/**
 * 探一次把握。
 *
 * @param {object} opts
 * @param {string} opts.baseURL  直连端点，如 https://api.deepseek.com/v1
 * @param {string} opts.apiKey
 * @param {string} opts.model
 * @param {string} opts.question 用户问题
 * @param {string} opts.material 本轮要判的材料（一般是 none 档要发的文本，或筛选后的候选）
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<null | {p:number, said:string, ok:true} | {p:null, said:string, ok:false, err:string}>}
 *   未配置返回 null；配置了但调用失败返回 ok:false（调用方按「拿不到把握」处理，不猜）。
 */
export async function probeConfidence(opts = {}) {
  const baseURL = String(opts.baseURL ?? "").trim().replace(/\/+$/, "");
  const apiKey = String(opts.apiKey ?? "").trim();
  const model = String(opts.model ?? "").trim();
  if (!baseURL || !apiKey || !model) return null;

  const material = String(opts.material ?? "").slice(0, Number(opts.materialCap ?? 8000));
  const question = String(opts.question ?? "");
  const timeoutMs = Math.max(Number(opts.timeoutMs ?? 20000), 1000);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let json;
  try {
    const res = await fetch(`${baseURL}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: PROBE_USER(question, material) }],
        max_tokens: 1,
        temperature: 1,
        logprobs: true,
        top_logprobs: 20,
      }),
      signal: ctl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { p: null, said: "", ok: false, err: `HTTP ${res.status} ${body.slice(0, 120)}` };
    }
    json = await res.json();
  } catch (err) {
    return { p: null, said: "", ok: false, err: String(err?.message ?? err).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }

  const choice = json?.choices?.[0];
  const said = String(choice?.message?.content ?? "").trim();
  const top = choice?.logprobs?.content?.[0]?.top_logprobs;
  const p = readAB(top);
  if (p === null) {
    // 端点不支持 logprobs 或首 token 不是 A/B —— 明确失败，不猜把握
    return { p: null, said, ok: false, err: "首 token 无 A/B logprob（端点可能不支持 logprobs）" };
  }
  return { p, said, ok: true };
}
