// 集合判定器（2026-11-06）
//
// 定位：筛选员只负责归类（A/M + 槽位 + 置信度），不再直接跟主智能体说话。
//      集合判定器是唯一出口，按判定结果分支，发**不同形态**的语料。
//
// 为什么要这么改：
//   旧口径是「A 集 + M 集全给，加标注，让收口者自己判」。11-06 中午实测，
//   指令层的约束（「没有就拒答」）不敌语料层的暗示（「这里有一堆相关内容」）——
//   改法让模型更敢答，141 道错题救回 15 条（31.9%），但 518 道对题里崩了 17.6%。
//   救的没崩的多。根因是语料形态统一，指令只能做全局偏移。
//
//   改法：把约束从指令层下沉到语料层。
//     answer  → 只发 A 集（按槽归集），M 集一条不发。干净，没有旁枝可联想。
//     partial → 发已覆盖的槽 + 明写还缺哪几个槽、该搜什么表达。给方向，不给答案。
//     none    → 发固定的一句话，语料区为空（2026-11-06 改）。
//               原来这档发「负向证据」：搜到 N 条、全部只提及未断言、逐条列原文。
//               看着像在帮忙，其实还是在暗示「这里有 N 条关于这个话题的材料」——
//               存在感还在，模型顺着这个存在感照样能编。这跟中午 A/M 混发是同一个错误，
//               只是缩小版。约束要下沉到语料层就得是减法：该拒时什么都不给。
//
// 判定规则照《拒答判定方法论 v2》的集合运算：
//   答   ⟺ A ⊇ Q
//   拒   ⟺ S ⊇ C ∧ A ∩ Q = ∅
//   其余 → 继续搜
// S（已搜表达）和 C（候选表达空间）拿不到——C 是开放集合，原理上枚举不完，
// 所以 refuse 的严格条件做不出来，这一版用 none 近似。
// 注意 none 的判据已改成只看 A：A 为空则 A ∩ Q = ∅ 必然成立，与 Q 无关，
// 因此 none 档不需要拆 Q，省一次 LLM 调用。

import { alignSlot } from "./setjudge.js";

/** 从问题里拆出「要求的槽位集合」Q。一次轻量调用，不改 screener 的输出契约。 */
export async function extractQSlots(llmClient, modelInfo, question, opts = {}) {
  if (!llmClient) throw new Error("llmClient 不可用（未注入 llm 依赖）");
  const system =
    "你是问题槽位拆解器。把用户问题拆成它要求的**槽位**（谓词）集合。\n" +
    "槽位是问题必须被填上的那一项，不是话题。\n" +
    '例：「X 项目的截止日期和负责人分别是什么」→ ["截止日期","负责人"]\n' +
    '例：「Y 会议是否已经确定」→ ["是否已定"]\n' +
    '例：「Z 系统迁移到了哪个环境」→ ["环境"]\n' +
    '单槽问题输出一个元素。槽位名要短（2-6 字），用问题里的原词。\n' +
    '只输出 JSON 数组，不要解释、不要代码块。';
  const user = `用户问题：${question}`;
  let text = "";
  for await (const chunk of llmClient.stream({
    provider: modelInfo.provider,
    model: modelInfo.model,
    system,
    messages: [
      {
        id: `linghun-judge-q-${Date.now()}`,
        role: "user",
        content: [{ type: "text", text: user }],
        source: { kind: "plugin", plugin: "linghun-assembler" },
      },
    ],
    maxTokens: opts.maxTokens ?? 200,
    temperature: 0,
  })) {
    const t = chunk?.delta?.text ?? chunk?.text ?? "";
    if (t) text += t;
  }
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) throw new Error(`槽位拆解输出非 JSON 数组: ${text.slice(0, 80)}`);
  const arr = JSON.parse(m[0]);
  if (!Array.isArray(arr) || !arr.length) throw new Error("槽位拆解为空");
  return arr.map((s) => String(s).trim()).filter(Boolean);
}

/**
 * 算集合。
 * @param {Array<{id,block}>} cands 候选（与 verdicts 按 id 对齐）
 * @param {Array} verdicts 筛选员输出
 * @param {string[]} qSlots 问题要求的槽位 Q
 */
export function computeSets(cands, verdicts, Q) {
  // Q 有两种形态：
  //   · 字符串数组——旧口径，LLM 现拆的槽名（"截止日期"/"负责人"）；
  //   · buildQ 的对象 {ask:[{slot,concept,label}], anchor, guard}——字典给的稳定槽。
  // 字典槽是 strategy 名（extract_date），筛选员不会这么写，
  // 所以对齐必须走 alignSlot 的三级容错（精确 / 口语别名 / 标签关键词），
  // 不能拿字符串直接比——直接比会让「日期」和 extract_date 永远对不上，
  // 每题都掉进 partial，A ⊇ Q 一次也判不成。
  // ⚠️ 对齐时传的是 ask 的**对象**，不是槽名字符串：
  // alignSlot 的第二级（口语别名）和第三级（标签关键词）都要读 a.label，
  // 只给字符串会让「日期」对不上 extract_date——每题都掉进 partial。
  const askItems = Array.isArray(Q)
    ? Q.map((x) => ({ slot: String(x) }))
    : ((Q && Q.ask) || []).map((m) => ({ slot: String(m.slot), label: String(m.label ?? "") }));
  const askSlots = askItems.map((m) => m.slot);
  const byId = new Map((verdicts ?? []).map((v) => [String(v.id), v]));
  const A = [];
  const M = [];
  (cands ?? []).forEach((c, i) => {
    const v = byId.get(String(c.id ?? i));
    const block = String(c.block ?? "").trim();
    if (!block) return;
    if (v && v.asserts === "yes") {
      A.push({ slot: String(v.slot ?? "").trim(), filled: String(v.filled ?? "").trim(), block, v });
    } else {
      M.push({ block, v });
    }
  });
  // 归集时把筛选员报的槽对齐到 Q 的槽名上。
  // 没给 Q（askSlots 为空）时按它自己报的槽收——那一路只用于「有没有断言」的判断。
  const filledSlots = new Set();
  for (const a of A) {
    if (!a.slot) continue;
    if (!askSlots.length) {
      filledSlots.add(a.slot);
      continue;
    }
    const hit = alignSlot(a.slot, askItems);
    if (hit) filledSlots.add(hit);
  }
  const uncovered = askSlots.filter((s) => !filledSlots.has(s));
  return {
    Q: askSlots,
    A,
    M,
    filledSlots: [...filledSlots],
    uncovered,
    // A ⊇ Q：Q 每个槽都有断言填上
    covered: uncovered.length === 0 && askSlots.length > 0,
    coverage: askSlots.length ? filledSlots.size / askSlots.length : 0,
  };
}

/**
 * none 档的固定文本（2026-11-06 主人定）。
 *
 * 为什么是固定常量，不是渲染：
 *   1. 之前这档发「负向证据」——搜到 N 条、全部只提及未断言、逐条列原文。
 *      看着像在帮忙，其实还是在暗示「这里有 N 条关于这个话题的材料」。
 *      存在感还在，模型顺着这个存在感照样能编。这跟中午 A/M 混发是同一个错误，只是缩小版。
 *   2. 约束要下沉到语料层，就得是减法：该拒时语料里压根没有可拼的碎片。
 *      不发「搜到 3 条但都不算」，什么都不发。
 *   3. 固定文本零成本、完全确定、可复现，跑批才可比。动态拼槽位还会让模型
 *      看到自己的问题被复述一遍，多一层暗示。
 *
 * 改这句话等于改实验条件，要单独跑一臂对照，不能跟别的改动混着跑。
 */
// A 集为空的出口（2026-11-07 主人定）。
//
// 这里有个关键区分：「一条断言都没判出来」≠「问题无解」。
// 检索是跑过的，候选也回来了，只是没有一条被认成断言——
// 可能是判错了，也可能答案确实以别的表述躺在原文里。
// 所以不能发「无可用语料」这种带结论的话（那是替收口者判了「答不出」），
// 只发一句固定的、指向原文的动作指令：回原文确认。
//
// 不发 M 集、不列哪几条被排除——负向证据的存在感本身就是暗示。
const NONE_TEXT =
  "【集合判定：无直接断言】本次候选没有一条对问题所问的槽做出断言。\n" +
  "这不等于问题无解：答案可能以别的表述存在于原文中，也可能在本次未召回的位置。\n" +
  "请回原文确认——用问题里的实体名、项目名、日期、编号等关键词重新定位，不要凭现有材料推断。";

// 第四档：报疑（2026-12-08）。
//
// 场景：检索走完（含可能的扩一轮）仍没判出断言，但把握探针指向「材料里似乎有」。
// 这时不能按 none 处理——none 的语义是「本次候选没有一条做出断言」，
// 而 P 高说明「有，但读不出来」。直接拒是判错，硬答是编。
// 按 R-C28（报疑 > 否决 > 判错），这里发「无法确认」而不是「无直接断言」。
const UNSURE_TEXT =
  "【集合判定：疑似有但未确认】检索结果里没有找到对问题所问的槽做出断言的条目，\n" +
  "但把握探针指向「材料里似乎存在相关信息」。这不等于没有，也不等于有。\n" +
  "请回原文确认——用问题里的实体名、项目名、日期、编号重新定位；\n" +
  "如果仍然找不到一条明确的断言，就直说「无法确认」，不要用相近内容拼一个出来。";

/**
 * 三档判定。
 *
 * 关键改动：先看 A 集空不空，不先看 Q。
 *   A 为空则 A ∩ Q = ∅ 必然成立，跟 Q 拆没拆出来无关——
 *   所以 none 档不需要拆 Q，能省掉一次 LLM 调用。
 *   Q 只在 A 非空时才需要（判 covered / partial）。
 */
export function decideSets(sets) {
  if (!sets.A.length) return "none"; // 一条断言都没有 → 拒
  if (!sets.Q.length) return "partial"; // 有断言但没拆槽 → 保守按部分给
  if (sets.covered) return "answer";
  return "partial";
}

/**
 * 按判定分支渲染。这是本文件存在的全部理由：
 * 不同判定发不同形态的语料，而不是同一份加不同标注。
 */
/**
 * filled 的渲染（2026-11-06）。
 *
 * 筛选员被要求把 filled 写成「槽 = 值」（"日期 = 2025-07-17"），
 * 但渲染时又拼了一遍 " = "，出来是「日期 = 日期 = 2025-07-17」。
 * 这里按内容判断：已经带等号的当整句用，只补分隔符。
 */
function fillText(filled) {
  const f = String(filled ?? "").trim();
  if (!f) return "";
  return /[=＝]/.test(f) ? ` · ${f}` : ` = ${f}`;
}

export function renderBySets(mode, sets, opts = {}) {
  const floor = opts.floor ?? 0.6;
  const confLabel = (v) => {
    const c = Number(v?.confidence ?? 0.5);
    return c >= 0.8 ? "高置信" : c >= floor ? "中置信" : "低置信";
  };
  const typeLabel = (v) => (v?.type === "fact" ? "事实" : "推测");

  if (mode === "answer") {
    // 只发 A 集，按槽归集。M 集一条不发——旁枝就是联想入口。
    const groups = new Map();
    for (const a of sets.A) {
      const k = a.slot || "未标槽";
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(a);
    }
    const body = [...groups.entries()]
      .map(([k, arr]) => {
        const lines = arr.map(
          (a) => `【断言·${k}${fillText(a.filled)}·${typeLabel(a.v)}·${confLabel(a.v)}】 ${a.block}`,
        );
        return `[槽：${k}] ${arr.length} 条\n${lines.join("\n\n")}`;
      })
      .join("\n\n");
    return (
      `【集合判定：可答】问题要求的 ${sets.Q.length} 个槽全部有直接断言（A ⊇ Q）。\n` +
      `以下只列填上槽位的条目，未填槽位的线索已过滤，不在本次材料里。\n\n${body}`
    );
  }

  if (mode === "partial") {
    // 发已覆盖的槽 + 明写缺什么、该搜什么。给方向，不给答案。
    const got = sets.filledSlots.length
      ? sets.filledSlots.map((s) => `  ✓ ${s}`).join("\n")
      : "  （无）";
    const miss = sets.uncovered.map((s) => `  ✗ ${s}`).join("\n");
    const aText = sets.A.map((a) => `【已填·${a.slot || "未标槽"}${fillText(a.filled)}】 ${a.block}`).join(
      "\n\n",
    );
    return (
      `【集合判定：部分覆盖】问题要求 ${sets.Q.length} 个槽，已填 ${sets.filledSlots.length} 个，还缺 ${sets.uncovered.length} 个。\n` +
      `已覆盖：\n${got}\n缺失：\n${miss}\n\n` +
      `还缺的槽不能靠现有材料拼出来。要回答得先补上这些槽的断言，` +
      `或者说明为什么补不上。\n\n` +
      (aText ? `【已填上的槽（${sets.A.length} 条）】\n${aText}` : "")
    );
  }

  // unsure：报疑。两轮都没判出断言，但探针说有——给方向不给结论。
  if (mode === "unsure") return UNSURE_TEXT;

  // none：固定文本。不发负向证据——存在感本身就是暗示。
  return NONE_TEXT;
}
