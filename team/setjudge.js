/**
 * 集合判定（Q/C/S/A/M 方法论落地，2026-11-06）
 *
 * 方法论出处：领域层/实验领域/拒答判定方法论.md v2。
 *   答   = A ⊇ Q（Q 每个谓词都有对齐断言）
 *   拒   = S ⊇ C ∧ A ∩ Q = ∅（表达空间全覆盖，且断言与 Q 无交）
 *   其余 = 继续搜
 *
 * 为什么判定独立成模块、不塞进筛选员提示词：
 * R-E25 实证筛选员兼做决策会误杀（守手命中率 37.9%，独立时 83.3%）——
 * 判「这条材料值不值得进上下文」和判「该答还是该拒」是两种判断，
 * 混在一环会互相污染。筛选员只做谓词对齐（这条候选填没填上某个槽），
 * 集合运算交给代码。方法论第四节也是这个分工：代码测覆盖度，模型做谓词对齐。
 *
 * 三个集合在这里怎么落地：
 *   Q = 字典给的 ask 槽（strategy 决定的回答形态）+ anchor（定位语）+ guard（可答性）
 *   A = verdicts 里 asserts=yes 的条目，按 slot 归集到 Q 的 ask 槽
 *   M = verdicts 里 asserts!=yes 的条目（提及了主题但没断言 Q 的成员）
 *   S/C 由检索侧回传（searched / candidates），本模块只做覆盖度判断
 *
 * 两条硬纪律（方法论 §2）：
 *   1. 谓词对齐——相关提及 ≠ 所问谓词的断言，MENTION 不可升级为断言。
 *      代码层的保障是：只有 asserts=yes 的条目才进 A，其余一律进 M。
 *   2. 拒答输出纯负向——Final 只声明 A ∩ Q = ∅ 本身，不附带任何 A 或 M 的成员。
 *      代码层的保障是 renderSetNote 在 refuse 分支不渲染任何候选原文。
 */

/** 判定动作。 */
export const SET_ACTIONS = ["answer", "refuse", "search_more", "no_q"];

/** 覆盖度默认阈值：方法论 §3 ① 说「趋近 1 才允许做负向主张」，0.9 是折中。 */
export const DEFAULT_COVERAGE = 0.9;

/**
 * 筛选员常用的中文槽名 → strategy。
 *
 * 这不是字典，是接口层的口语对照表。字典管「问题里的词什么意思」，
 * 这张表管「筛选员嘴里的词对应哪个槽」——两件事。
 * 没有它，「负责人」永远对不上 extract_entity（标签写的是「实体」），
 * 而筛选员说「负责人」是最自然的事。
 */
const SLOT_ALIASES = {
  extract_date: ["日期", "时间", "什么时候", "哪天", "截止", "deadline", "date", "when"],
  extract_entity: ["谁", "负责人", "角色", "团队", "部门", "实体", "归属", "owner", "who"],
  extract_value: ["数值", "数量", "多少", "比例", "比率", "数字", "number", "count", "value", "ratio"],
  extract_status: ["状态", "是否已定", "定了没", "status"],
  extract_rule: ["规则", "要求", "约束", "标准", "门槛", "rule", "requirement", "criteria"],
  extract_method: ["做法", "方案", "怎么办", "路径", "办法", "method", "approach", "how"],
  extract_definition: ["定义", "是什么", "含义", "definition", "what"],
  extract_sequence: ["顺序", "先后", "步骤顺序", "sequence", "order"],
  extract_reason: ["原因", "为什么", "理由", "reason", "why"],
  extract_process: ["流程", "步骤", "process", "procedure"],
  extract_preference: ["偏好", "倾向", "preference"],
  summarize: ["概述", "总结", "summary"],
  compare: ["比较", "对比", "compare"],
  resolve_conflict: ["冲突", "矛盾", "conflict"],
  self_reference: ["本人", "自己", "self"],
};

/**
 * 把筛选员报的 slot 对齐到 Q 的 ask 槽。
 *
 * 为什么需要对齐层：筛选员报的是自然语言短标签（「截止日期」「负责人」），
 * Q 的 ask 槽是 strategy（extract_date / extract_entity）。两边字面不同。
 * 根治办法是让筛选员从 Q 给的 slot_options 里做选择题（见 renderSlotOptions），
 * 这一层只做容错——它没按清单报时，靠标签和口语对照兜一层，不让整条判定挂掉。
 *
 * @param {string} slotText 筛选员报的 slot
 * @param {Array<{slot:string,label:string}>} askSlots Q.ask
 * @returns {string|null} 对齐上的 ask 槽名，对不上返回 null
 */
export function alignSlot(slotText, askSlots) {
  const s = String(slotText ?? "").trim().toLowerCase();
  if (!s) return null;
  const asks = Array.isArray(askSlots) ? askSlots : [];
  // ① 精确匹配（筛选员按 slot_options 报时走这条）
  for (const a of asks) {
    if (!a?.slot) continue;
    if (s === String(a.slot).toLowerCase()) return a.slot;
    if (a.label && s === String(a.label).toLowerCase()) return a.slot;
  }
  // ② 口语对照：筛选员说「负责人」→ extract_entity。
  //    只在 Q 确实问了这个槽时才认，不会把无关槽硬塞进来。
  for (const a of asks) {
    const aliases = SLOT_ALIASES[a?.slot] ?? [];
    if (aliases.some((k) => s.includes(k.toLowerCase()))) return a.slot;
  }
  // ③ 标签关键词：把「实体（谁/哪个团队）」拆成 实体 / 谁 / 哪个团队。
  //    括号里的内容要留着——那正是筛选员会说的词。
  for (const a of asks) {
    const lab = String(a?.label ?? "");
    if (!lab) continue;
    const keys = lab
      .replace(/[（(]/g, "/")
      .replace(/[）)]/g, "")
      .split(/[\/、,，]/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
    if (keys.some((k) => s.includes(k) || k.includes(s))) return a.slot;
  }
  return null;
}

/**
 * 主判定：给定 Q、筛选员的 verdicts、检索统计，返回该答 / 该拒 / 继续搜。
 *
 * @param {object} Q 字典给的 Q：{ask:[{slot,concept,label}], anchor:[], guard:[]}
 * @param {Array} verdicts 筛选员判定：{asserts:"yes"|"no", slot, filled, ...}
 * @param {object} stats 检索统计：{searched, candidates, exhausted, threshold}
 * @returns {{action:string, filled:string[], empty:string[],
 *            a_count:number, m_count:number, coverage:number|null, why:string}}
 */
export function judgeSet(Q, verdicts, stats = {}) {
  const ask = Array.isArray(Q?.ask) ? Q.ask : [];
  const vs = Array.isArray(verdicts) ? verdicts : [];

  // Q 建不起来 → 不做集合判定。字典没判出「问什么」的题，
  // 硬套 A ⊇ Q 只会得到「A ∩ Q = ∅」这个假拒答信号。
  if (!ask.length) {
    return {
      action: "no_q", filled: [], empty: [], a_count: 0, m_count: vs.length,
      coverage: null,
      why: "字典没判出 ask 槽，建不起 Q——不能做集合判定，只能走兜底",
    };
  }

  // A：只收 asserts=yes。这是「谓词对齐」的代码保障——
  // 相关提及不算断言，MENTION 不升级。
  const filled = new Map();
  let aCount = 0;
  for (const v of vs) {
    if (v?.asserts !== "yes") continue;
    aCount += 1;
    const slot = alignSlot(v.slot, ask);
    if (slot) {
      if (!filled.has(slot)) filled.set(slot, []);
      filled.get(slot).push(v);
    }
  }
  const filledSlots = [...filled.keys()];
  const empty = ask.map((a) => a.slot).filter((s) => !filled.has(s));
  const mCount = vs.length - aCount;

  // S ⊇ C：覆盖度。检索侧没回传就当作「没到顶」，此时不允拒。
  // 方法论 §3 ① 说得很硬：只有覆盖度趋近 1 才允许做负向主张。
  const searched = Number(stats?.searched);
  const candidates = Number(stats?.candidates);
  const coverage =
    Number.isFinite(searched) && Number.isFinite(candidates) && candidates > 0
      ? Math.min(1, searched / candidates)
      : null;
  const threshold = Number.isFinite(Number(stats?.threshold))
    ? Number(stats.threshold)
    : DEFAULT_COVERAGE;
  const exhausted = stats?.exhausted === true || (coverage !== null && coverage >= threshold);

  const base = { filled: filledSlots, empty, a_count: aCount, m_count: mCount, coverage };

  // ① 答：A ⊇ Q
  if (empty.length === 0) {
    return { ...base, action: "answer",
             why: `A ⊇ Q：${filledSlots.join("/")} 都有对齐断言（${aCount} 条）` };
  }

  // ② A ∩ Q = ∅：断言一条都没落到所问的槽上
  if (filledSlots.length === 0) {
    // 热主题缺断言 = 强「没有」。主题被多方讨论过（|M| 大），
    // 但所问属性从未被断言——这是可以负责地说「没有」的形态。
    if (mCount > 0 && exhausted) {
      return { ...base, action: "refuse",
               why: `A ∩ Q = ∅ 且 |M|=${mCount} 且覆盖度到顶：` +
                    `主题被讨论过，但所问的 ${empty.join("/")} 从未被断言` };
    }
    if (mCount > 0) {
      return { ...base, action: "search_more",
               why: `A ∩ Q = ∅ 但覆盖度未到顶（${coverage === null ? "未知" : coverage.toFixed(2)}）：` +
                    `先扩 C 再搜，不能据此拒` };
    }
    // 冷主题检索空 = 弱「没有」。优先怀疑检索失败。
    return { ...base, action: "search_more",
             why: "|H|≈0：一条都没搜到，先扩 C（换表达再搜），不能据此拒" };
  }

  // ③ 部分填充：继续搜
  return { ...base, action: "search_more",
           why: `Q 还有空槽（${empty.join("/")}），已填 ${filledSlots.join("/")}` };
}

/**
 * 生成槽位选项清单，交给筛选员做选择题。
 *
 * 这是「Q 稳定、可对齐」的落点：不让筛选员自由发挥写槽名，
 * 而是给它一份封闭清单，报 slot 时只能从里面选（或报 none）。
 * 它判不了「这是 time_when 还是 time_deadline」，但看一眼答案
 * 是不是日期就知道该选「日期」——这正是它该做的谓词对齐。
 *
 * @param {object} Q
 * @returns {string} 拼进筛选员提示词的一行说明
 */
export function renderSlotOptions(Q) {
  const ask = Array.isArray(Q?.ask) ? Q.ask : [];
  if (!ask.length) return "";
  const opts = ask.map((a) => `${a.slot}（${a.label || ""}）`).join(" / ");
  const guard = Array.isArray(Q?.guard) ? Q.guard : [];
  const guardNote = guard.length
    ? `\n本题的可答性约束：${guard.join("、")}。` +
      (guard.includes("maybe_absent")
        ? "这类问题文档里常常没写明具体值——找不到就照实报 no，不要拼。"
        : "")
    : "";
  return (
    `\n【本题要填的槽（由字典判定，只能从这几个里选，不要自己造名字）】\n` +
    `${opts}\n` +
    `slot 字段必须原样写上面括号外的英文名（如 ${ask[0].slot}）；` +
    `如果这条候选填的是别的槽，slot 写 "none"。` +
    guardNote
  );
}

/**
 * 渲染集合判定结果，作为素材包尾部指令注入。
 *
 * 纪律（方法论 §2 硬纪律 2）：refuse 分支**不渲染任何候选原文**。
 * 实证：abstention_3 拒对了核心但附带 scope items 列表，judge 判 Incorrect——
 * 拒答必须纯负向，任何附带内容都会被判成「给了信息」。
 *
 * @param {object} decision judgeSet 的返回值
 * @param {object} Q
 * @returns {string} 空串表示不注入
 */
export function renderSetNote(decision, Q) {
  if (!decision?.action || decision.action === "no_q") return "";
  const ask = Array.isArray(Q?.ask) ? Q.ask : [];
  const asked = ask.map((a) => a.label || a.slot).join("、") || "（无）";
  const lines = [];

  if (decision.action === "answer") {
    lines.push(`【集合判定·A ⊇ Q】本题问的是：${asked}。`);
    lines.push(
      `已检索到的断言覆盖了所问的槽（${decision.filled.join("/")}，共 ${decision.a_count} 条）。` +
        `直接给结论，并标出依据来自哪条。`
    );
  } else if (decision.action === "refuse") {
    lines.push(`【集合判定·A ∩ Q = ∅】本题问的是：${asked}。`);
    lines.push(
      `语料里主题被提到过（${decision.m_count} 条线索），但**没有一条断言了所问的内容**。` +
        `结论：语料中没有这个信息。`
    );
    lines.push(
      `纪律：只声明这一点，不要附带任何线索原文、范围清单或相关条目——` +
        `拒答必须纯负向，附带的任何内容都会被判成「给了信息」。`
    );
  } else {
    lines.push(`【集合判定·继续搜】本题问的是：${asked}。`);
    lines.push(`${decision.why}。`);
    lines.push(
      `纪律：还没搜全就不要下结论。已填的槽可以引用，空的槽不许猜、不许用相关主题顶上。`
    );
  }
  return "\n\n" + lines.join("\n");
}
