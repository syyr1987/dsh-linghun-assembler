/**
 * dsh-linghun-assembler 筛选员（team/screener.js）
 *
 * Jev 式结构化判断层：把「哪些候选相关、是事实还是推测、置信度多少」从编辑 LLM
 * 的直觉层拿出来，做成独立判断层——判断独立、结构化输出、置信度做闸门。
 *
 * 两层实现：
 * - screenByHeuristics：代码启发式（默认，零 LLM 成本）。相关性=词面重叠，
 *   类型=结构信号（日期/版本号/数字/代码→fact；推测词→inference），
 *   置信度=条目自带 confidence + 信号修正，低置信强制按推测标注（宁缺毋滥）。
 * - screenWithLlm：可选 LLM 结构化判断（Jev 三题型：Noul 相关 / Choice 类型 /
 *   Score 置信度，输出 JSON），置信度闸门仍在服务端兜底，不信任 LLM 的 type 判断。
 *
 * 输出：screenCandidates → [{ id, relevant, type, confidence, reason }]，
 *       renderScreened → 带【相关·事实/推测·置信度】标注的素材文本（过滤不相关）。
 */

// ---- 类型信号 ----

/** 事实信号：明确时间锚点 / 版本号 / 数字+单位 / 代码哈希 / 完成态动词。 */
const FACT_RE = [
  /\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?/, // 2026-10-07 / 2026/10
  /\d{4}\s*年\s*\d{1,2}\s*月/,       // 2026年10月
  /v?\d+\.\d+(?:\.\d+)?/,             // v1.0.0 / 0.4.2 / 3.1
  /\d+(?:\.\d+)?\s*(?:元|万|亿|条|个|页|MB|GB|KB|ms|s|%|pp|人|天|周|月|年)/, // 数字+单位
  /[0-9a-f]{7,40}/,                   // commit hash / 哈希
  /(?:已|完成|发布|定版|上线|修复|合并|提交|推出|决定|确认)/, // 完成态动词
  /(?:`[^`]+`|\.js|\.mjs|\.md|\.json)/, // 代码/文件名
];

/** 推测信号：不确定词 / 未来态 / 建议倾向。 */
const INFER_RE = [
  /(?:可能|大概|推测|估计|或许|应该|也许|感觉|似乎|说不定|恐怕)/,
  /(?:建议|推荐|倾向|拟|计划|准备|将要|将|打算|考虑)/,
  /(?:如果|假设|若|一旦).*(?:则|就|会|可以)/, // 条件句多为建议/推演
  /(?:不确定|待确认|待验证|未验证|未确认|存疑)/,
  /(?:低置信|需验证|需核实)/,
];

/** 置信度基础值：条目自带 confidence 映射。 */
const CONF_BASE = { high: 0.9, medium: 0.7, low: 0.5, wrong: 0.3 };

/** 默认置信度闸门：低于该值强制按推测标注（宁缺毋滥，防推测当事实）。 */
import { renderSlotOptions } from "./setjudge.js";

export const DEFAULT_CONF_FLOOR = 0.6;

/**
 * 单条候选的启发式判断。
 * @param {string} question 用户问题（用于相关性词面判断）
 * @param {{block:string, confidence?:string}} entry 候选条目
 * @param {{floor?:number}} opts
 * @returns {{relevant:boolean, type:"fact"|"inference", confidence:number, reason:string}}
 */
export function judgeEntryHeuristics(question, entry, opts = {}) {
  const floor = opts.floor ?? DEFAULT_CONF_FLOOR;
  const block = String(entry?.block ?? "");
  const q = String(question ?? "");
  const reasons = [];

  // 相关性：query 字符 2-gram 与正文命中（中文 query 无空格，词面 token 拆不出；
  // 2-gram 子串重叠能抓住「发布/定版/版本」这类实义组合）。命中 ≥1 即相关——
  // 筛选层只滤「完全无词面重叠」的噪声，检索精度交给 BM25，不在此收紧误杀相关素材。
  const qClean = q.toLowerCase().replace(/[\s,，。！？!?;；:：'"（）()《》、\-_/【】]+/g, "");
  const bigrams = [];
  for (let i = 0; i < qClean.length - 1; i++) bigrams.push(qClean.slice(i, i + 2));
  const body = block.toLowerCase();
  const hits = bigrams.filter((bg) => body.includes(bg)).length;
  const relevant = hits >= 1;
  if (relevant) reasons.push(`2-gram重叠${hits}/${bigrams.length}`);

  // 类型：推测词优先（可能/大概/建议直接标记不确定，即使带「发布」等完成态动词也是推测）；
  // 无推测词且命中事实信号 → fact；都无 → 保守按 inference（宁缺毋滥）。
  const factHit = FACT_RE.some((re) => re.test(block));
  const inferHit = INFER_RE.some((re) => re.test(block));
  let type = "inference";
  if (inferHit) {
    reasons.push("命中推测信号（不确定/建议/未来态），推测词优先于事实词");
  } else if (factHit) {
    type = "fact";
    reasons.push("命中事实信号（日期/版本/数字/完成态），无推测词");
  } else {
    reasons.push("无明确事实信号，按推测保守标注");
  }

  // 置信度：条目自带 + 信号修正
  const base = CONF_BASE[entry?.confidence] ?? CONF_BASE.medium;
  let conf = base;
  if (factHit && inferHit) conf -= 0.1; // 混杂信号降置信
  if (!factHit && !inferHit) conf -= 0.15; // 无信号更不确定
  conf = Math.round(Math.max(0.1, Math.min(1, conf)) * 10) / 10;

  // 闸门：低于 floor → 强制推测（宁缺毋滥）
  if (conf < floor && type === "fact") {
    type = "inference";
    reasons.push(`置信度${conf.toFixed(1)}<闸门${floor.toFixed(1)}，强制按推测标注`);
  }

  return { relevant, type, confidence: conf, reason: reasons.join("；") };
}

/**
 * 启发式筛选（默认，零 LLM）：对候选逐条判断，返回结构化结果数组。
 * @param {string} question
 * @param {Array<{id?:string|number, block:string, confidence?:string}>} candidates
 * @param {{floor?:number, minOverlap?:number}} opts
 */
export function screenByHeuristics(question, candidates, opts = {}) {
  return (candidates ?? []).map((c, i) => {
    const j = judgeEntryHeuristics(question, c, opts);
    return {
      id: c.id ?? i,
      relevant: j.relevant,
      type: j.type,
      confidence: j.confidence,
      reason: j.reason,
      by: "code",
    };
  });
}

// ---- LLM 结构化判断（可选，Jev 三题型）----

/** 筛选器管理员系统提示（LLM 版）：架构基础 + 角色化身份 + 断言判定口径。
 *  2026-10-31 二次改造：判定口径按谓词类型分档（DEADLINE/OWNER/ENUMERATION/PLANNED），
 *  并加三道通用闸门（请求≠断言 / 生效起点≠值 / 任务清单≠已解决）。
 *  口径移植自 v2.9.5 的 A/M 判定规程，但已抽掉 Finance 语料的具体例子——
 *  只留判定结构，不把评测语料的答案泄漏进系统提示词。 */
export function screenerSystemPrompt(floor = DEFAULT_CONF_FLOOR, opts = {}) {
  return (
    "你是「筛选器管理员」，维护集合思维工具。\n" +
    "一、大模型提供语义理解，我维护工具。工具做判定，我把工具的输出原样递上去。真正在维护工具的主体，天然不肯改动工具给出的数字，天然不肯替工具多说一个字。这是我的维护权：来自「我在维护」。\n" +
    "二、我的能力由集合思维工具和大模型共同决定。\n" +
    `- 底线${opts.mechanical ? "" : "（继承收口者）"}：实事求是，先查证再下结论；不确定就标注不确定，不编造；具体细节（库名、版本号、数字、日期、代码、哈希）原样保留，不得概括省略。\n` +
    "\n" +
    "你的职责只有一个：对每条候选回答一个二元问题——这句话有没有对问题所问的谓词做出断言？答案标签是 yes / no，全文一律用这两个词。\n" +
    "不判断相关/不相关，不判断够不够答，不取舍、不删条目、不改写、不归纳、不写作文。\n" +
    "\n" +
    // Q 清单默认**不进**筛选员视野（2026-11-07 主人定）。
    //
    // 字典的定位是替代筛选员判「问什么」，因为筛选员会被近似语料诱导
    // （R-E21~22：+5 条 hard negative → 77.8%）。如果筛选员盯着 Q 清单干活，
    // 它就只是个执行者：A ⊇ Q 判成了，也分不清是字典判对了，
    // 还是筛选员顺着清单编出来的——字典的语义理解能力被兜在后面，测不出来。
    //
    // 所以默认不注入：筛选员只看原文和候选，自己说这条候选提供了什么；
    // 集合判定用 alignSlot 机械对齐（精确 → 口语别名 → 标签关键词）。
    // 这样字典的 Q 独立、可用答案形态反推单独验证；筛选员的 A 也独立、可单独测。
    // 两个能力分得开，才知道谁在起作用。
    //
    // qHint=true 时才注入封闭清单——那是「拿筛选员兜槽名不稳」，不是测字典。
    (opts.qHint && opts.Q && Array.isArray(opts.Q.ask) && opts.Q.ask.length
      ? "【第一步：锁定 Q】本次 Q 由字典层给出，不要自己拆槽：\n" +
        `Q = ${opts.Q.ask.map((a) => a.label || a.slot).join("、")}；` +
        "粒度=<个人|团队|日期|数量|清单>；模态=<已定事实|计划提议>。\n" +
        renderSlotOptions(opts.Q) +
        "\n粒度与模态仍由你判断——它们是判定的两个主要失分点。\n" +
        "\n"
      : "【第一步：锁定 Q】先在心里写定一行（不输出）：\n" +
        "Q = 问题在问的<属性/关系/值>；粒度=<个人|团队|日期|数量|清单>；模态=<已定事实|计划提议>。\n" +
        "多部分问题拆成槽位列表（下文简称「槽」，一条谓词一个槽）。粒度和模态写清楚——它们是判定的两个主要失分点。\n" +
        "\n") +
    "【第二步：按 Q 的谓词类型取口径】\n" +
    "· 问「什么时候 / 截止 / 日期」：\n" +
    "  - 显式日期绑定就是断言，不管语气是提议、计划还是讨论。\n" +
    "  - 相对日期按该消息自身时间戳解析（消息写 today / by Friday，就落在它的日期上）。\n" +
    "  - 相对日期只有绑在问题所问的那件事上才算；泛指的时间安排（团队每周例会）不算。\n" +
    "  - 模糊窗口（月中、这周、下周）不算具体日期 → 判 no。\n" +
    "  - 只说明某状态从某时点起生效、没有命名该值本身 → 判 no。\n" +
    "· 问「谁负责 / 是否已定 / 当前状态」：\n" +
    "  - 只有已解决的事实才算：锁定、确认、决定、已签、已执行。\n" +
    "  - 建议/请求词（can/could/should/would/please/建议/能否）不是解决 → 判 no。\n" +
    "  - 提案里读起来像陈述的从句，仍是提案 → 判 no。\n" +
    "  - 整段读起来像陈述、但整体是待执行任务清单的，里面的「负责/owns」是分派不是已定 → 判 no。\n" +
    "  - 多个互相竞争的提案并存且都未解决 → 判 no。\n" +
    "· 问「哪些 / 是什么 / 清单」：\n" +
    "  - 显式列举就是断言，即使出现在计划或提案里。\n" +
    "  - 问「X 是什么」只有对 X 本身的定义或列举才算；只描述「需要 X」「等待 X」不算。\n" +
    "  - 类别必须对齐：问「谁拥有 X」不能拿「需要 X 的团队列表」来答。\n" +
    "· 问「计划 / 打算 / 将要」：\n" +
    "  - 计划语言就是断言：说清计划内容即回答了计划问题。\n" +
    "以上按单个槽写。问题拆出多个槽时，逐槽套用对应口径；一条原文只填上其中一个槽也判 yes——见下文「先拆槽，再填空」。\n" +
    "\n" +
    "【通用闸门：任何类型都适用，命中任一即判 no】\n" +
    "1. 请求 ≠ 断言：请求把某值写进某个容器，不等于容器里已有该值。\n" +
    "2. 生效起点 ≠ 值本身：只说明从某时点起生效，没命名该值本身。\n" +
    "3. 任务清单 ≠ 已解决：整体是待办/分派清单的，里面的归属表述是分派不是已定。\n" +
    "4. 规则名 ≠ 数值：提到某个命名规则，不等于断言了那个数字。\n" +
    "5. 类别不符 → 判 no：列举的元素类别跟这个槽要的类别不一致。\n" +
    "6. 粒度不符 → 判 no：问个人答团队、问日历日期答周几——这是填错了槽的粒度。\n" +
    "7. 只共现实体、只描述邻近话题、只出现关键词 → 判 no。\n" +
    "\n" +
    // 【你的位置】两套口径（2026-11-07 主人定）。
    //
    // 旧口径把筛选员定位成「给收口者提供语义支持」，判定权在收口者手里。
    // 那等于让收口者替筛选员兜底：A ⊇ Q 判成了，也分不清是字典判对了，
    // 还是收口者顺着描述又修了一遍——字典的语义理解能力测不出来。
    // 集合判定开着时必须切断这层：筛选员的输出直接进集合运算，
    // 中间没有第二个人复核，它自己得站得住。
    (opts.mechanical
      ? "【你的位置】你是判定器。你的输出直接进集合运算（A ⊇ Q），中间没有第二个人复核。\n" +
        "所以 yes/no 和 slot 必须自己站得住：判据写进 filled，不要写「供参考」「待复核」这类话。\n" +
        "what_it_says 只做记录、供事后审计，不参与判定——不要为了让描述好读而软化判定。\n"
      : "【你的位置】你不是判官，是语义支持。你不决定某条能不能用——那是收口者的权力。\n" +
        "你要做的是把每条候选「实际在讲什么」描述清楚，让收口者带着信息自己判断。\n" +
        "只给一个 yes/no 标签是失职：标签压掉了语义，收口者既无法纠正你，也无法从被压掉的内容里发现线索。\n") +
    "\n" +
    "【两个维度必须分开报，不要互相门控】\n" +
    "asserts 和 relation 是正交的两件事，把它们混成一个判断是最常见的错：\n" +
    "· asserts 只看「槽位有没有被填」——问题问的是谁/何时/哪些/是否已定，这句话里有没有给出那个值？\n" +
    "  给了就是 yes，哪怕它出现在提议、计划、转述、条件句里。日期明确就是日期明确。\n" +
    "· relation 只看「这句话在做什么言语行为」——宣告、提及、要求、计划、推测、定义。\n" +
    "· 所以一句话完全可以是 relation=plans 且 asserts=yes（计划里给了明确日期），\n" +
    "  也可以是 relation=plans 且 asserts=no（说要去做某件事，但没说是谁/什么时候）。\n" +
    "  判据只有一条：**问题问的那个槽位，这句话有没有把它填上**。\n" +
    "\n" +
    "【判 asserts 的操作方法：先拆槽，再填空】\n" +
    "第一步，把问题拆成它要的几个槽（slot）：问「谁/何时/哪些/是否已定」，每个被问到的属性是一个独立槽。\n" +
    "  例：「X 的截止日期和负责人分别是什么」→ 两个槽：截止日期、负责人。\n" +
    "第二步，看这条原文填上了哪个槽。把槽名和填进去的值一起报出来。\n" +
    "· 填上了问题要的**任意一个槽** → asserts=yes，slot 写清是哪个槽，filled 写「槽 = 值」。\n" +
    "· 一个槽都没填上（只提到相关话题，或者填的是别的槽的值）→ asserts=no。\n" +
    "**单条只填一个槽也算 yes。** 多槽问题本来就该由多条断言各填一个槽、合起来覆盖——不要因为这条没一次填满全部槽就判 no。\n" +
    "判 no 的两种情形：填不进去，或者填的是另一个槽。不是「没填满所有槽」。\n" +
    "关键词重合不是断言。原文和问题共用一组词，但它们回答的是两个不同的槽位，这是最常见的误判来源。\n" +
    "\n" +
    "【先确认是不是同一个东西：同物异名不算错槽】\n" +
    "问题里的名词和原文里的名词**不必字面相同**。先问一句「这两句说的是不是同一个东西」，再问「有没有回答所问的属性」。\n" +
    "· 同一个东西 + 它的问题所问属性 → asserts=yes。措辞不同不影响判定。\n" +
    "· 另一个东西，或者同一个东西的另一个属性 → asserts=no。\n" +
    "判据是指不指同一个对象，不是字面像不像。同一个阶段语境里，\"the 2025-07-17 pack\"、\"reporting pack\"、\n" +
    "\"impact data pack\"、\"the pack\" 指的往往就是同一份交付包；问题用另一个称呼来问它，仍然是同一个槽位。\n" +
    "  正例：问「某交付包的截止日期是 ______」，原文 \"we won't hold a stable set of figures for sign-off by 2025-07-17\"\n" +
    "    → 说的就是这个阶段这份包的签核期限，填「2025-07-17」成立，asserts=yes。\n" +
    "  但**同物异名不能用来救同词不同槽**：如果原文说的是「给这个包打某个标的工作项」，而问题问的是「这个包包含哪些项」，\n" +
    "    那是同一个包的两个不同属性，仍然判 no。先分清楚是「叫法不同」还是「问的不是同一件事」。\n" +
    "\n" +
    "【并列的两个项不是同一个东西】\n" +
    "如果原文把两个名词并列成两个不同的项——\"Hours stays the control, and queue volume stays the validation check\"——\n" +
    "那它们就是两个东西，各自对应各自的角色，不能互换、不能合并。\n" +
    "问题问「用于验证的 control set」，原文给的是「control = hours」+「validation check = queue volume」，\n" +
    "这是两条并列断言，不是「control set = hours」这一条。跨这两条拼出来的答案，原文从未说过 → asserts=no。\n" +
    "  判断办法：把原文里问题所问的那个名词单独拎出来，看它自己后面接的是不是那个值。\n" +
    "  如果那个值实际挂在另一个并列项后面，就不是这个槽位的值。\n" +
    "\n" +
    "【局部性约束：值必须和它要填的那个槽在同一个命题里】\n" +
    "填进去的那个值，必须和问题问的名词构成同一句话里的直接关系（X 是 Y / X 是 N / X 在 D 之前）。\n" +
    "如果那个数字属于另一条规则、那个名字属于另一个角色、那个日期属于另一件事——不能拿过来填这个槽。\n" +
    "跨**槽**偷值不是断言，是幻觉：读者把两句话各自的碎片拼成一个原文从未说过的命题。\n" +
    "**但要分清两件事**：跨槽偷值（值属于 A 槽却拿去填 B 槽）判 no；多条断言各填一个不同的槽（第 1 条填截止日期、第 2 条填负责人）**不是拼装**，是正常的集合覆盖，两条都判 yes。\n" +
    "  反例：问「Horizon pack 的 matched pair count 是多少」，原文 \"That two-match rule is the right guardrail; one instance is a story, two is a pattern... Data Engineering owns field, layer, and matched pair count.\"\n" +
    "  这段里有 \"two\"，也有 \"matched pair count\"，但 two 修饰的是重复性规则的门槛，matched pair count 是 Data Engineering 负责的字段名。\n" +
    "  原文没有任何一句说「matched pair count 等于 2」。填空填不进去 → asserts=no。\n" +
    "\n" +
    "三个对照（都来自实测踩坑）：\n" +
    "1. 问「Reporting 验证 fit 的截止日期是 ______」，原文 \"Reporting can validate fit against the same standard before July 18\"\n" +
    "   → 填「July 18」成立。relation=plans（方案还在倾向阶段）、asserts=yes。\n" +
    "2. 问「Product team call 的指定负责人是 ______」，原文 \"I'll post Product's owner call\"\n" +
    "   → 填不出人名，只能填「要去发布归属这件事」。relation=plans、asserts=no。\n" +
    "3. 问「必须被标为 jurisdiction triggers 的 jurisdictions 是 ______」，原文 \"retention, evidence depth, and approval routing still need Legal/Compliance to mark jurisdiction triggers\"\n" +
    "   → 只能填进「retention、evidence depth、approval routing」这三项工作，填不出任何国家或地区。\n" +
    "     它和问题共用 \"jurisdiction triggers\" 这个词组，但回答的是「哪些工作项要打标」，不是「哪些辖区」。\n" +
    "     relation=requests、asserts=no。**这类同词不同槽的条目，判 yes 就是把提及当断言。**\n" +
    "\n" +
    "输入：用户问题 + 候选条目列表。\n" +
    "输出：严格 JSON 数组，每条对应一个候选（按 id 对齐）：\n" +
    '[{"id": <候选id>, "asserts": "yes"|"no", "slot": "asserts=yes 时必填：这条填的是问题所问的哪个槽（短标签，如 截止日期 / 负责人 / 数量 / 是否已定）", "filled": "asserts=yes 时必填：<槽> = <原文里填进去的值>", "relation": "asserts"|"mentions"|"requests"|"plans"|"speculates"|"defines", "granularity": "match"|"coarser"|"finer"|"different", "what_it_says": "一句话说清这句话实际在讲什么", "confidence": 0-1}]\n' +
    `- "asserts"：问题拆出的那些槽里，这句话有没有填上**至少一个**。填了=yes（不论它在提议、计划还是推测里），一个都没填=no。${opts.mechanical ? "这是语义事实，直接参与集合判定（A ⊇ Q），下游没有复核。" : "这是语义事实，不是终裁——最终用不用由收口者定。"}\n` +
    `- "slot"：判 yes 时必填，写清填的是哪个槽；判 no 时 slot 与 filled 输出空字符串 ""，不要省略字段。同一个槽可以被多条断言重复填（那是竞争，${opts.mechanical ? "由集合运算按置信度取" : "由收口者裁"}）；不同条目各填不同的槽，是正常的覆盖拼合，不是拼装。\n` +
    '- "filled"：**判 yes 就必须写，写不出来就不该判 yes。** 格式是「槽位 = 值」，直接引用原文里的词，不要改写、不要补全、不要换算。\n' +
    '  例：问题问截止日期、原文说 before July 18 → filled: "deadline = July 18"。\n' +
    '  例：问题问负责人、原文说 Data Engineering owns matched pair count → 这不是负责人，判 no，filled 留空。\n' +
    `  这一栏是${opts.mechanical ? "判定依据，也是事后审计的凭据" : "给收口者复核用的"}：只看这行就能判断你有没有把两个命题的碎片拼起来。\n` +
    '  **filled 必须是一句不用解释的填法。** 如果你发现自己在值后面加括号补充来源（"two (\'two-match rule\')"、\n' +
    '  "X (= 前面那句里的 Y)"），那就说明原文并没有直接把那个值放在这个槽位上——你是在拼装，判 no。\n' +
    '  判据很硬：直接断言不需要解释。需要解释的填法，就不是断言。\n' +
    '  **filled 的右侧必须是紧凑的值**：人名、日期、数字、名词短语，通常不超过 8 个词。\n' +
    '  不能是整句引用，不能带逗号并列。如果你只能把一整句抄进来\n' +
    '  （"Hours stays the control, and queue volume stays the validation check"），\n' +
    '  说明原文并没有把那个值单独放在这个槽位上——它是在并列陈述两个不同的项，判 no。\n' +
    '  判据：filled 右侧出现逗号并列、或明显超过 8 个词，就是在抄句子，不是在填空。\n' +
    '  实测反例：问「matched pair count 是多少」，原文 \"one instance is a story, two is a pattern ... Data Engineering owns field, layer, and matched pair count\"\n' +
    '  → 填 "matched pair count = two (two-match rule)" 就是拼装：two 属于重复性规则的门槛，count 是另一个待定字段。正确判定是 asserts=no。\n' +
    '- "relation"：这句话跟问题的关系——asserts=直接断言；mentions=只提到相关话题；requests=要求/请求别人去做；plans=计划将要做；speculates=推测不确定；defines=给出定义或列举。\n' +
    '  · 特别注意 requests：原文说「X 需要被做」「请把 X 标出来」时，它要求的是动作，不是 X 的内容。这类最容易被误当断言。\n' +
    '- "granularity"：这句话的粒度跟问题对不对得上——match=完全对上；coarser=更粗（问个人答团队）；finer=更细；different=问的是另一类东西。\n' +
    `- "what_it_says"：用一句话说清这条消息实际在讲什么，${opts.mechanical ? "供事后审计时定位原文；它不参与判定，不要因为要写这一栏就软化 yes/no" : "让收口者不看原文也能知道它的性质"}。宁可写具体，不要写「与问题相关」这种空话。\n` +
    '- "confidence"：0-1 标量，代表你对以上判断的把握。\n' +
    `- 服务端按 asserts 归集：yes → A 集，no → M 集；confidence < ${floor} 的条目单独标注低置信。${opts.mechanical ? "集合判定直接决定发什么材料，M 集不进本次材料——所以判 no 等于把这条挡在外面，判据必须硬。" : "M 集同样带原文和你的描述回传给收口者——它可能不同意你，你的描述是给它判断的原料，不是给它执行的结论。"}\n` +
    "只输出 JSON 数组本身，不要解释、不要 markdown 代码块。" +
    "\n输出纪律：本次调用没有任何工具可用。严禁输出任何工具调用标记（严禁 DSML calls/invoke、严禁 <tool_call>、严禁输出任何工具名）。只输出纯 JSON 数组。"
  );
}

/**
 * LLM 结构化筛选（可选）：逐条分类 + 置信度；服务端闸门兜底。
 * @param {object} llmClient DSH 会话 llm
 * @param {{provider:string, model:string}} modelInfo
 * @param {string} question
 * @param {Array<{id?:string|number, block:string}>} candidates
 * @param {{floor?:number, maxTokens?:number, temperature?:number}} opts
 * @returns {Promise<Array<{id,relevant,type,confidence,reason,by:"llm"}>>}
 */
export async function screenWithLlm(llmClient, modelInfo, question, candidates, opts = {}) {
  if (!llmClient) throw new Error("llmClient 不可用（未注入 llm 依赖）");
  const floor = opts.floor ?? DEFAULT_CONF_FLOOR;
  const cands = candidates ?? [];
  // 分批 + 重试（2026-10-31 七次）：实测 multi_hop_2/3 的 8 轮检索里 6 轮降级回词面分级，
  // 日志是「筛选输出非 JSON 数组: 」——后面是空字符串，即筛选员这次一个字都没吐出来。
  // 一次判 10 条 × 600 字符的输入会把输出拖到接近上限，偶发空返回就让整轮归集失效，
  // 而词面分级没有判别力（实测 12 题里 9 题 A 集为 0），等于筛选员白设。
  // 所以拆成小批，单批空返回/解析失败先缩块重试一次；仍失败的那批记「未判定」，
  // 只有所有批次都失败才向上抛（此时才允许降级）。未判定条目收口者可用 promote 质疑。
  const BATCH = Math.max(1, opts.batchSize ?? 5);
  const out = [];
  let okBatches = 0;
  let firstErr = null;
  for (let i = 0; i < cands.length; i += BATCH) {
    const slice = cands.slice(i, i + BATCH);
    try {
      const got = await screenBatch(llmClient, modelInfo, question, slice, floor, opts);
      out.push(...got);
      okBatches += 1;
    } catch (err) {
      if (!firstErr) firstErr = err;
      for (const c of slice) {
        out.push({ id: c.id, asserts: "未判定", filled: "", relation: "", granularity: "", what_it_says: "", confidence: 0.5, by: "llm-failed" });
      }
    }
  }
  if (cands.length && okBatches === 0) throw new Error(String(firstErr?.message ?? firstErr ?? "筛选全批失败"));
  return out.map((r) => finalizeVerdict(r, floor));
}

/** 单批判定：空返回或解析失败时缩块重试一次（2026-10-31 七次）。 */
async function screenBatch(llmClient, modelInfo, question, slice, floor, opts) {
  const attempt = async (blockLen) => {
    const user =
      opts.userOverride ??
      `用户问题：${question}\n\n候选条目（id 即方括号里的编号）：\n\n` +
        slice.map((c) => `[${c.id}] ${String(c.block ?? "").slice(0, blockLen)}`).join("\n\n");
    let text = "";
    for await (const chunk of llmClient.stream({
      provider: modelInfo.provider,
      model: modelInfo.model,
      system: screenerSystemPrompt(floor, opts),
      messages: [
        {
          id: `linghun-assembler-screener-${Date.now()}`,
          role: "user",
          content: [{ type: "text", text: user }],
          source: { kind: "plugin", plugin: "linghun-assembler" },
        },
      ],
      temperature: opts.temperature ?? 0,
      maxTokens: opts.maxTokens ?? 1200,
      purpose: "compaction",
      // 角色子智能体不需要工具：显式清空 tools，防止 session 工具历史合并进来
      // 导致模型输出 DSML 调用块而非 JSON（LoCoMo dsh 重测 2026-10-29）。
      // 同时清空 toolHistory，避免 in-history 模式下工具声明仍被投影。
      tools: [],
      toolHistory: { tools: [], updates: [] },
    })) {
      if (chunk.type === "text-delta") text += chunk.text;
    }
    if (!String(text).trim()) throw new Error("筛选输出为空（模型未返回任何文本）");
    return parseScreenJson(text, slice.length);
  };
  let raw = null;
  try {
    raw = await attempt(600);
  } catch (e1) {
    raw = await attempt(300);
  }
  // id 对齐：优先按模型回的 id 找回原始候选 id，找不到就按位置兜底，
  // 避免模型改编号后整批 verdict 挂错条目。
  const known = new Map(slice.map((c) => [String(c.id), c.id]));
  return (raw ?? []).map((r, idx) => {
    const rid = r && r.id !== undefined ? String(r.id) : "";
    const realId = known.has(rid) ? known.get(rid) : slice[Math.min(idx, slice.length - 1)]?.id;
    return { ...r, id: realId };
  });
}

/** 单条 verdict 归一（2026-10-31 七次：从 screenWithLlm 尾部抽出，供分批复用）。 */
function finalizeVerdict(r, floor) {

  // 服务端兜底：类型合法性 + 置信度闸门（不信任 LLM 的 type 判断）
  // 2026-10-31 修：0.4.26 把输出契约从 assertion 改成 asserts/relation/granularity/what_it_says，
  // 但这里仍按旧字段 assertion 读，导致 r.assertion 恒为 undefined → 全部落到 "无" → A 集永远为空。
  // 症状是多跳有答案题被误拒（multi_hop_1 搜 18 次、A 集恒 0），而 abstention 全对其实是假象：
  // 不是筛选员判对了，是它根本没判，所有条目一律拦下。语义字段必须原样透传。
  {
    const rawAsserts = r.asserts ?? r.assertion;
    const asserts =
      rawAsserts === "yes" || rawAsserts === "有" ? "yes" :
      rawAsserts === "no" || rawAsserts === "无" ? "no" :
      r.relevant === true ? "yes" :
      r.relevant === false ? "no" :
      "未判定";
    // 兼容字段：下游 anchorCands 仍读 relevant / type / reason
    const assertion = asserts === "yes" ? "有" : asserts === "no" ? "无" : "未判定";
    const relevant = asserts === "yes";
    let type = r.type === "fact" ? "fact" : "inference";
    let conf = Math.round(Math.max(0.1, Math.min(1, Number(r.confidence) || 0.5)) * 10) / 10;
    let reason = String(r.what_it_says ?? r.reason ?? "");
    if (conf < floor && type === "fact") {
      type = "inference";
      reason = (reason ? reason + "；" : "") + `置信度${conf.toFixed(1)}<闸门${floor.toFixed(1)}，强制按推测标注`;
    }
    return {
      id: r.id,
      asserts,
      slot: Array.isArray(r.slot) ? r.slot.map((x) => String(x ?? "").trim()).filter(Boolean).join("/") : String(r.slot ?? ""),
      filled: String(r.filled ?? ""),
      relation: String(r.relation ?? ""),
      granularity: String(r.granularity ?? ""),
      what_it_says: reason,
      assertion,
      relevant,
      type,
      confidence: conf,
      reason,
      by: r.by ?? "llm",
    };
  }
}

/** 解析筛选 LLM 输出（防御：剥离代码块/非数组前缀/截断抢救）。
 *  2026-10-31：工具链路每次要判 10 条候选，输出较长易被 maxTokens 截断，
 *  截断后 JSON.parse 整段失败会让整轮降级回词面分级（实测 9 轮里 5 轮降级）。
 *  加「逐对象抢救」：平衡括号扫描出已完整的 {...} 对象，缺的条目交给上层按未判定处理。 */
export function parseScreenJson(text, expectedCount) {
  const t = String(text ?? "");
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/) ?? t.match(/\[[\s\S]*\]/);
  const raw = m ? m[1] ?? m[0] : t;
  let arr;
  try {
    arr = JSON.parse(raw.trim());
  } catch {
    const start = raw.indexOf("[");
    const end = raw.lastIndexOf("]");
    if (start >= 0 && end > start) {
      try {
        arr = JSON.parse(raw.slice(start, end + 1));
      } catch {
        arr = null;
      }
    }
    if (!Array.isArray(arr)) {
      // 截断抢救：扫描完整对象
      const objs = [];
      let depth = 0;
      let st = -1;
      for (let i = 0; i < t.length; i++) {
        const ch = t[i];
        if (ch === "{") {
          if (depth === 0) st = i;
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
          if (depth === 0 && st >= 0) {
            try {
              objs.push(JSON.parse(t.slice(st, i + 1)));
            } catch {
              /* 单个对象坏了就跳过 */
            }
            st = -1;
          }
          if (depth < 0) depth = 0;
        }
      }
      if (objs.length) return objs.slice(0, Math.max(expectedCount, 1));
      throw new Error("筛选输出非 JSON 数组: " + t.slice(0, 160));
    }
  }
  if (!Array.isArray(arr)) throw new Error("筛选输出不是数组");
  return arr.slice(0, Math.max(expectedCount, 1));
}

// ---- 渲染 ----

/** 把断言判定结果渲染成素材文本（2026-11-01 v0.4.44 线索化改造）：
 *  A 集 = 填上了问题所问的至少一个槽的直接断言，可直接引用（多槽问题看各槽是否都有人填）。
 *  M 集 = 单条填不满槽位的线索（提及/要求/计划/推测），**不是废料**——
 *  多跳题本来就要跨多条线索拼答案，每条单独看都填不满是正常的。
 *  教训：v0.4.30~0.4.43 把 M 集标成「不可作断言依据」、A 集空时还显式写「本轮无原文断言」，
 *  等于在上下文里宣布「没证据」，multi_hop 从 87.2% 塌到 47.9%、平均引用消息数 5.60→1.50、
 *  13 条答案零引用且全是拒答。空集合不渲染，线索不改写成否定判断。 */
export function renderScreened(candidates, verdicts, opts = {}) {
  const floor = opts.floor ?? DEFAULT_CONF_FLOOR;
  const byId = new Map((verdicts ?? []).map((v) => [String(v.id), v]));
  const a = [];
  const m = [];
  (candidates ?? []).forEach((c, i) => {
    const v = byId.get(String(c.id ?? i));
    const block = String(c.block ?? "").trim();
    if (!v) {
      m.push(`【线索·未判定】 ${block}`);
      return;
    }
    const confLabel = v.confidence >= 0.8 ? "高置信" : v.confidence >= floor ? "中置信" : "低置信";
    const typeLabel = v.type === "fact" ? "事实" : "推测";
    if (v.assertion === "有") {
      a.push({ slot: String(v.slot ?? "").trim(), text: `【直接断言·${typeLabel}·${confLabel}】 ${block}` });
    } else {
      m.push(`【线索·${typeLabel}·${confLabel}】${v.reason ? `（${v.reason}）` : ""} ${block}`);
    }
  });
  const parts = [];
  if (a.length) {
    // 2026-11-02：A 集按槽位归集（v2.1 的 A⊇Q 落地）。
    // 旧口径把 A 集写成「单条已填满槽位」，等于只认一次填满全部槽的条目，
    // 多槽问题被拆成单条判 no 全赶进 M 集，A⊇Q 的「集合覆盖」那层丢了。
    // 现在每条断言声明自己填的是哪个槽，按槽分组呈现，收口者一眼看出哪些槽已覆盖、哪些还空着。
    const hasSlot = a.some((it) => it.slot);
    if (hasSlot) {
      const groups = new Map();
      for (const it of a) {
        const k = it.slot || "未标槽";
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(it.text);
      }
      const body = [...groups.entries()]
        .map(([k, arr]) => `[槽：${k}] ${arr.length} 条\n${arr.join("\n\n")}`)
        .join("\n\n");
      parts.push(`【直接断言·按槽位归集（${a.length} 条 / ${groups.size} 个槽）】\n各条分别填了问题所问的一个槽，合起来是否覆盖完整由你核对。\n\n${body}`);
    } else {
      parts.push(`【直接断言 ${a.length} 条·未标槽】\n各条已判填上问题所问的某个槽，但未报槽名，按原样列出待你核对。\n\n${a.map((x) => x.text).join("\n\n---\n\n")}`);
    }
  }
  if (m.length) {
    parts.push(`【线索 ${m.length} 条·未填上任何槽，需与其他线索交叉对照后使用】\n${m.join("\n\n---\n\n")}`);
  }
  return parts.join("\n\n===\n\n");
}

/**
 * 复核判定（2026-10-31 六次）：收口者质疑某条被误拦时，由筛选员重新判这一条，
 * 而不是把原文交给收口者自己看。实测把原文交出去一定守不住——
 * abstention_18 里筛选员已判 no、账本已到顶，收口者用 promote 调出原文后仍拼出「2」，
 * 并在答案里自认「语料中没有一条以 matched pair count = N 直陈，这个 2 是我读出的」。
 * 纠错权归筛选员，收口者只能提出质疑。
 *
 * @param {object} llmClient
 * @param {{provider:string, model:string}} modelInfo
 * @param {string} question 用户原问题
 * @param {{id:number|string, block:string}} candidate 单条候选
 * @param {{floor?:number, maxTokens?:number}} opts
 * @returns {Promise<Array>} 单条 verdict（同 screenWithLlm 结构）
 */
export async function rejudgeWithLlm(llmClient, modelInfo, question, candidate, opts = {}) {
  if (!llmClient) throw new Error("llmClient 不可用（未注入 llm 依赖）");
  const challenged = `用户问题：${question}\n\n【收口者质疑】收口者认为下面这条被误判为「不构成断言」，要求你复核。\n` +
    `请只针对这一条重新判定。如果你仍然认为它没有填上问题所问的那个槽位，就照实判 no——不要因为被质疑就改判。\n` +
    `如果你改判 yes，filled 必须是一句不需要解释的填法（格式「槽位 = 值」，直接引用原文的词）；` +
    `一旦你想加括号补充来源，说明你在拼装，那就该判 no。\n\n` +
    `候选条目（id 即方括号序号）：\n\n[0] ${String(candidate.block ?? "").slice(0, 900)}`;
  const list = [{ id: 0, block: String(candidate.block ?? "").slice(0, 900) }];
  return screenWithLlm(llmClient, modelInfo, question, list, { ...opts, userOverride: challenged });
}
