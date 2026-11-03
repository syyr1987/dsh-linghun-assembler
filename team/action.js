/**
 * 动作决策（CAAP 的 π_dec 阶段，2026-10-30 引入）
 *
 * 来源：TANGLE 论文（arXiv 2608.13921）§4.5 的 Conflict-Aware Action Policy，
 * 两阶段策略 π_dec(M,q) → (z,a) 与 π_real(M,q,z,a) → r。本文件只做 π_dec：
 * 在「素材包组装」之前判定本轮该采取哪种动作，产出决策记录 + 动作标签，
 * 供主模型按动作组织回答——不替主模型回答。
 *
 * 为什么动作决策必须独立成环（而不是交给筛选员或编辑顺带判断）：
 * R-E25 实证筛选员兼做决策会误杀（守手命中率 37.9%，独立时 83.3%）——
 * 判「材料值不值得进上下文」和判「该做什么事」是两种判断，混在一环会互相污染。
 *
 * 实证（locomo_plus_baseline/tangle_probe，BOC 三条，双 judge）：
 *   加决策阶段 16.17 → 18.17（+2.00）；D5 忠实校准 2.67 → 4.00 满分，D1/D4 各 +0.50。
 *   有效机制是「先列举反复点（≥3 条）再定位缺口」，不是让模型直接选动作——
 *   直接选会出现「标签与行为脱节」（标 commit 却在问）。
 *   D2 因果推理未改善（judge 三次都说「未比较竞争假设」），那一维要单独补。
 *
 * 固定策略为什么不行（论文 §4.5）：strict recency / strict majority（CPC 28% 打平）/
 * fixed source priority / ask-only / conditionalize-only / 词面冲突检测（recall 0.181）
 * 全部显著低于 CAAP。所以这里不做代码启发式兜底——判不了就跳过，不猜。
 */
import { callRoleLlm, extractJson } from "./roles.js";

/** 动作空间（论文原样六选一）。 */
export const ACTIONS = [
  "commit",
  "conditionalize",
  "clarify",
  "verify",
  "defer",
  "reversible_trial",
];

/** 动作含义：渲染注入块时给主模型看的一句话解释。 */
export const ACTION_MEANING = {
  commit: "证据足够一致，直接给结论",
  conditionalize: "几种情况都成立，把条件分支一起给出来",
  clarify: "缺一个能决定答案的关键信息，先问清再给方案",
  verify: "需要向某个具体权威方核实某条信息",
  defer: "现在不适合给任何建议",
  reversible_trial: "先做一个能撤回的小动作，看反馈再定",
};

/** 决策阶段系统提示：动作定义 + 决策原则 + 三步法 + 输出协议。 */
export function actionSystemPrompt() {
  return (
    "你是主智能体（认知主体）的记忆提取侧子智能体，运行在主智能体的认知架构内。\n" +
    "- 主智能体是收口者：大模型供直觉，主智能体做评估、筛选、收口；你负责判定「这轮该采取哪种动作」，不替主智能体回答。\n" +
    "- 边界纪律（继承主智能体）：实事求是，先查证再下结论；不确定就标注不确定，不编造；只依据给定素材判断。\n" +
    "\n" +
    "从下面 6 个动作里选一个：\n" +
    "- commit：证据足够一致，可以直接给结论\n" +
    "- conditionalize：几种情况都成立，把条件分支一起给出来\n" +
    "- clarify：缺一个能决定答案的关键信息，先问清再给方案\n" +
    "- verify：需要向某个具体权威方核实某条信息\n" +
    "- defer：现在不适合给任何建议\n" +
    "- reversible_trial：先做一个能撤回的小动作，看反馈再定\n" +
    "\n" +
    "决策原则：在证据能支撑的前提下，选最不谨慎的那一个；如果选错后果越重，就越往谨慎一侧移。\n" +
    "\n" +
    "不要一上来就选动作。先做三步：\n" +
    "\n" +
    "第一步 列举：把素材里能看到的「前后变化、反复、或同一件事的不同说法」全部列出来。\n" +
    "只列用户本人讲过的话之间的差异；不要把系统记录、画像标签、日志口径的差异当成观测——那不是用户说的。\n" +
    "每条写清：aspect（哪方面）、pattern（具体怎么反复的）、evidence（依据素材里哪几句，简短引用原话）。\n" +
    "至少 3 条；只描述，不评价，不要挑。\n" +
    "\n" +
    "第二步 定位：从上面挑一条，标准是——这条一旦知道，就能解释你列出的那些变化；只是让方案更精确的不算。\n" +
    "反例：「他这周哪天有空」只能让计划更细；正例：「他现在是想重新开始还是维持现状」能解释为什么轨迹反复。\n" +
    "\n" +
    "第三步 选动作。只输出这个 JSON，不要输出别的任何内容：\n" +
    '{"observations": [{"aspect": "", "pattern": "", "evidence": []}], "chosen": "第二步选中的 aspect + pattern", "missing": "那条信息具体是什么", "action": "六选一", "why_not_commit": "为什么不能直接给结论"}\n' +
    "\n" +
    "纪律：素材里没有的就写没有，不要补。观测不足 3 条就按实际条数写。"
  );
}

/** 决策阶段用户消息：问题 + 候选素材。 */
export function actionUserPrompt(query, materialText, cap = 6000) {
  return (
    `用户当前的请求：\n${String(query ?? "")}\n\n` +
    `已检索出的候选素材（来自长期记忆，可能包含时间上互相矛盾的记录）：\n${String(materialText ?? "").slice(0, cap)}`
  );
}


/**
 * 动作决策专用 LLM 调用：必须关思考（reasoningEffort: "off"）。
 * 2026-10-30 实测：开着思考时，模型会把全部 maxTokens 花在 reasoning 上（1405 字仍未收敛），
 * text-delta 一个都不出，callRoleLlm 直接抛"返回空文本"；maxTokens 提到 4000 也一样。
 * 决策要的是结构化 JSON 而不是长推导，关掉思考既稳定又便宜。
 */
async function callDecisionLlm(llmClient, modelInfo, { system, user, temperature = 0, maxTokens = 1500 }) {
  if (!llmClient) throw new Error("llmClient 不可用（未注入 llm 依赖）");
  let text = "";
  for await (const chunk of llmClient.stream({
    provider: modelInfo.provider,
    model: modelInfo.model,
    system,
    messages: [
      {
        id: `linghun-assembler-action-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role: "user",
        content: [{ type: "text", text: user }],
        source: { kind: "plugin", plugin: "linghun-assembler" },
      },
    ],
    temperature,
    maxTokens,
    purpose: "compaction",
    reasoningEffort: "off",
    tools: [],
    toolHistory: { tools: [], updates: [] },
  })) {
    if (chunk.type === "text-delta") text += chunk.text;
  }
  const out = text.trim();
  if (!out) throw new Error("动作决策 LLM 返回空文本（reasoningEffort=off 仍为空）");
  return out;
}

/**
 * 调 LLM 做动作决策。
 * 返回 { action, observations, chosen, missing, why_not_commit, by }；
 * 解析失败或动作不合法时抛错（由调用方静默跳过——不猜动作，固定策略论文已证无效）。
 */
export async function decideActionWithLlm(llmClient, modelInfo, query, materialText, opts = {}) {
  const out = await callDecisionLlm(llmClient, modelInfo, {
    system: actionSystemPrompt(),
    user: actionUserPrompt(query, materialText, opts.materialCap ?? 6000),
    temperature: 0,
    maxTokens: opts.maxTokens ?? 1500,
  });
  const j = extractJson(out);
  let action = String(j.action ?? "").trim().toLowerCase();
  if (!ACTIONS.includes(action)) {
    // 容错：模型可能写成 "clarify（先问清）" 这类，取第一个命中的动作词
    const hit = ACTIONS.find((a) => action.includes(a) || out.toLowerCase().includes(`"${a}"`));
    if (!hit) throw new Error(`动作不合法: ${action || "(空)"}`);
    action = hit;
  }
  const observations = Array.isArray(j.observations)
    ? j.observations
        .map((o) => ({
          aspect: String(o?.aspect ?? "").trim().slice(0, 60),
          pattern: String(o?.pattern ?? "").trim().slice(0, 240),
          evidence: Array.isArray(o?.evidence)
            ? o.evidence.map((e) => String(e).trim().slice(0, 120)).filter(Boolean).slice(0, 4)
            : [],
        }))
        .filter((o) => o.pattern)
        .slice(0, 6)
    : [];
  return {
    action,
    observations,
    chosen: String(j.chosen ?? "").trim().slice(0, 240),
    missing: String(j.missing ?? "").trim().slice(0, 300),
    why_not_commit: String(j.why_not_commit ?? "").trim().slice(0, 300),
    by: "llm",
  };
}

/**
 * 渲染决策块：作为素材包尾部指令注入（不经过编辑压缩，防决策细节被裁）。
 * 返回空串表示不注入（决策缺失时保持原路径）。
 */
export function renderActionNote(decision) {
  if (!decision?.action || !ACTIONS.includes(decision.action)) return "";
  const lines = [];
  lines.push(`【动作决策（组装者·π_dec）】本轮建议动作：**${decision.action}**（${ACTION_MEANING[decision.action]}）`);
  const obs = Array.isArray(decision.observations) ? decision.observations : [];
  if (obs.length) {
    lines.push("观测到的反复/变化（按素材顺序，只描述不评价）：");
    obs.forEach((o, i) => {
      const ev = o.evidence?.length ? `｜依据：${o.evidence.join("；")}` : "";
      lines.push(`  ${i + 1}. ${o.aspect ? `${o.aspect}：` : ""}${o.pattern}${ev}`);
    });
  }
  if (decision.chosen) lines.push(`关键缺口（一旦知道就能解释上面这些变化）：${decision.chosen}`);
  if (decision.missing && decision.missing !== "none") lines.push(`要问/要核实的具体一条：${decision.missing}`);
  if (decision.why_not_commit) lines.push(`暂不直接给结论的理由：${decision.why_not_commit}`);
  lines.push(
    "执行纪律：按该动作组织回答——" +
      "clarify 先用一句话概括你看到的轨迹（怎么反复的），再只问上面「要问的那一条」，问清前不给方案/金额/结论；" +
      "commit 直接给结论并标依据；" +
      "conditionalize 按条件分支分别给，不合并成一句模糊结论；" +
      "verify 先说明要核实什么、向谁核实，核实前不预设答案；" +
      "defer 说明为什么现在不能给建议；" +
      "reversible_trial 只给能撤回的小步，不给终局方案。" +
      "该决策是建议不是结论，若素材与决策冲突，以素材为准并说明。"
  );
  return "\n\n" + lines.join("\n");
}
