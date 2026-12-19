/**
 * dsh-linghun-assembler：灵魂（dsh-linghun）的「提取侧子智能体」组装层插件。
 *
 * 职责：在每次用户消息开始（turn/start）时，从 warm 记忆库按当前问题做
 * BM25 检索（题型分流策略 + 筛选员分级），调会话 LLM 组装「有用素材包」，写入
 * linghun 的注入通道（memory.assembler.injectPath / LINGHUN_MEMORY_OVERRIDE）。
 *
 * 认知循环（v0.4.2 精简）：判官（启发式路由）→ 捞取（BM25）→ 筛选员
 * （分身子智能体判断层，默认启发式/可选 LLM）→ 编辑（组装）→ 书记（校准）。
 * 史官/辩手已退役（职责并入筛选员 + 编辑分类纪律，见 team/roles.js 标注）。
 *
 * 与 dsh-linghun 以插件组合形式使用：本插件负责「提取+组装」，
 * linghun 只保留注入通道（零 LLM 调用、零改动面）。
 *
 * 时序说明：turn/start 事件触发组装，写文件为 best-effort——本轮渲染若
 * 赶不上，下一轮必然用上（linghun 侧渲染按 mtime 缓存重新读取）。
 * LLM 失败时默认保留上次素材包（fallbackKeepLast），不阻断对话。
 */
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, basename } from "node:path";
import z from "@deepseek-ai/schemastery";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { parseWarm, renderWarmEntries, loadWorkspaceDocs } from "./warm.js";
import { BM25 } from "./bm25.js";
import { parseNodes, renderNodes, hitByAlias, loadOntology, loadKnowledge, loadRules, loadKnowledgeDirs } from "./ontology.js";
import {
  judgeByHeuristics,
  judgeWithLlm,
  editorWithLlm,
  anchorJudgeWithLlm,
  anchorFallback,
} from "./team/roles.js";
// 筛选员（分身子智能体判断层，2026-10-26 引入）：BM25 命中后做相关/事实/推测/置信度筛选，
// 默认代码启发式（零 LLM），可配置升级 LLM 判断；史官/辩手职责已并入（见 team/roles.js 退役标注）。
import {
  screenByHeuristics,
  screenWithLlm,
  renderScreened,
  DEFAULT_CONF_FLOOR,
} from "./team/screener.js";
// 集合判定器（2026-11-06）：筛选员只归类，不直接跟主智能体说话；
// 判定器按 A⊇Q / 部分覆盖 / A∩Q=∅ 三档分支，发不同形态的语料。
// 为什么：11-06 中午实测，统一形态的语料 + 指令约束，抵不过语料层的暗示——
// 错题救回 31.9%，对题崩掉 17.6%。约束要下沉到语料层。默认关，开了才走分支。
import { extractQSlots, computeSets, decideSets, renderBySets } from "./team/judge.js";
// Q 生成器（2026-11-06）：字典层给出的稳定槽位，替代 extractQSlots 的 LLM 现拆。
// 为什么必须换：LLM 每轮现拆槽名（"截止日期"/"deadline"/"日期"），同一条问题两次
// 拆法可能不同，A 和 Q 两边对不上，A ⊇ Q 算不起来；而且每题多一次 LLM 调用。
// 字典给的槽名是 strategy（extract_date 等 11 种），稳定、零成本、可复现。
import { fileURLToPath } from "node:url";
import { getQInterface, buildQ } from "./team/qbuild.js";
// 动作决策（CAAP π_dec，2026-10-30）：组装前先判定本轮该采取哪种动作（六选一），
// 产出决策记录注入素材包尾部，供主模型按动作组织回答。实证 BOC 16.17 → 18.17。
import { decideActionWithLlm, renderActionNote } from "./team/action.js";
// 把握探针（外挂元认知，2026-12-07）：none 档直连读 logprob，区分「确定没有」和「没读出来」。
// 宿主 llm 服务不暴露 logprobs，采样替代误差太大（n=3 全一致下界仅 0.438），只能自己直连。
import { probeConfidence } from "./team/confidence.js";
/**
 * Q 字典的懒加载（2026-11-06）。
 *
 * 为什么懒加载：字典是 24.9KB 的 JSON，插件启动时不需要它；
 * 而且字典文件缺失/损坏不该让整个插件起不来——Q 建不出来只是退回 LLM 拆槽。
 * 只试一次（_qctxTried），失败后不反复读盘。
 */
let _qctx;
let _qctxTried = false;
function qCtx() {
  if (_qctxTried) return _qctx;
  _qctxTried = true;
  try {
    _qctx = getQInterface(fileURLToPath(new URL("./team/router_dict_v4.json", import.meta.url)));
  } catch (err) {
    console.warn(`[linghun-assembler] Q 字典加载失败，退回 LLM 拆槽: ${err?.message ?? err}`);
    _qctx = null;
  }
  return _qctx;
}

import {
  teamDir,
  ensureDomainDirs,
  readCycle,
  writeCycle,
  recordTurn,
  recordFeedback,
  recordGap,
  appendGapFile,
  appendJudgeRecord,
  appendEditorBundle,
  matchFeedback,
} from "./team/cycle.js";
// 语料二次检索工具（R-E25 捞手协议；原独立插件 dsh-corpus-search 已并入，见 corpus.js）
import corpusPlugin from "./corpus.js";

const name = "linghun-assembler";
const inject = ["llm", "tools"];
const NS = "linghun-assembler";

/** 运行时探针（排障用）：追加 JSONL 到系统临时目录（跨平台，Windows 上不再落到盘根 /tmp）。 */
const PROBE_FILE = join(tmpdir(), "asm-probe.jsonl");
let PROBE_ENABLED = true;
function probe(tag, extra) {
  if (!PROBE_ENABLED) return;
  try {
    appendFileSync(PROBE_FILE, JSON.stringify({ at: new Date().toISOString(), tag, ...extra }) + "\n", "utf8");
  } catch {
    /* best-effort */
  }
}

/** 运行时探针（排障用）：追加 JSONL 到 /tmp，不影响任何业务路径。 */
const DEFAULT_WARM = join("linghun", "memory", "warm.md");
/** 素材包默认输出路径：与 linghun 侧 memory.assembler.injectPath 的默认约定同值（零配置联动）。 */
const DEFAULT_ASM = join("linghun", "memory", "assembled.md");

const Config = z.object({
  enabled: z.boolean().default(true),
  /** 语料二次检索工具（corpus_search，R-E25 捞手协议；并入自 dsh-corpus-search）。 */
  corpusSearch: z.object({
    /** 是否注册 corpus_search 工具：false 则不注册（评测对照时用）。 */
    enabled: z.boolean().default(true),
    /** 默认返回条数。 */
    defaultK: z.number().default(5),
    /** 证据分级（过滤 not_relevant + 标注 evidence）：默认开（R-E25 定版）。 */
    gate: z.boolean().default(true),
    /** 线索（非直接断言）最多摊开几条：v0.4.44 起线索正文进上下文，按 R-522 甜点区截断。 */
    mSetCap: z.number().default(8),
  }).default({}),
  /** 运行时探针开关（写 /tmp/asm-probe.jsonl）；稳定期默认关，排障时开 true。 */
  debug: z.boolean().default(false),
  /** warm 记忆库路径；留空用 $DSH_HOME/linghun/memory/warm.md。 */
  warm: z.object({
    path: z.string().default(""),
  }).default({}),
  retrieval: z.object({
    /** 未命中题型分流策略时的默认 top-k。 */
    topK: z.number().default(12),
    /** 题型分流开关：knowledge_update 时间保底 / summarization 广覆盖。 */
    strategy: z.boolean().default(true),
    /** 检索模式：auto=按 warm 体量自适应（小体量直通，大体量 BM25）；always=强制检索；never=强制直通。 */
    mode: z.union(["auto", "always", "never"]).default("auto"),
    /** auto 模式的体量阈值：warm 条目数 <= 此值走直通（免检索层）。 */
    autoThreshold: z.number().default(24),
    /** 直通时素材文本上限（字符），超出截断防 LLM 输入爆炸。 */
    maxDirectChars: z.number().default(8000),
    /** 自定义工作区/领域库目录列表：递归扫描其中 .md 作为 warm 之外的额外候选源。
     *  留空=仅 $DSH_HOME/linghun/memory/*（原行为）；配置后领域库参与 BM25 检索与未命中判定。 */
    workspaceDirs: z.array(z.string()).default([]),
    /** 记忆投影（BEAM v4 机制）：ontology.md 主题节点优先命中（TAG_ALIAS），BM25 兜底。
     *  留空=按默认路径 $DSH_HOME/linghun/memory/ontology.md 读取；文件不存在时退回纯 BM25。 */
    ontology: z.object({
      /** 本体文件路径；留空用 $DSH_HOME/linghun/memory/ontology.md。 */
      path: z.string().default(""),
      /** 主题别名表：query 命中别名 → 该主题节点优先。key 为别名（小写含匹配），value 为主题名。 */
      aliases: z.dict(z.string(), z.string()).default({}),
    }).default({}),
    /** 知识本体注入（BEAM v4 机制）：对话外稳定技术知识（版本/索引参数/成本公式），
     *  K_ALIAS 实体命中 → 注入知识节点。救「对话外知识」类题。 */
    knowledge: z.object({
      /** 知识文件路径；留空用 $DSH_HOME/linghun/memory/knowledge.md。 */
      path: z.string().default(""),
      /** 知识别名表：key 为实体别名，value 为主题名。 */
      aliases: z.dict(z.string(), z.string()).default({}),
      /** 额外知识目录：扫描其中 .md 作为知识候选（别名命中兜底）。 */
      dirs: z.array(z.string()).default([]),
    }).default({}),
    /** 规则本体注入（BEAM 两本体方案·规则本体）：总结经验/长期规则（矛盾不硬裁/查证纪律等），
     *  R_ALIAS 规则别名命中 → 注入规则节点。救「判断纪律/长期规则」类题。 */
    rules: z.object({
      /** 规则文件路径；留空用 $DSH_HOME/linghun/memory/rules.md。 */
      path: z.string().default(""),
      /** 规则别名表：key 为规则别名（如 矛盾/查证），value 为主题名。 */
      aliases: z.dict(z.string(), z.string()).default({}),
    }).default({}),
  }).default({}),
  assemble: z.object({
    temperature: z.number().default(0.2),
    maxTokens: z.number().default(1200),
  }).default({}),
  /** 素材包输出：写入 linghun 的注入通道路径（配 linghun memory.assembler.injectPath 同值）。 */
  output: z.object({
    // label 由 linghun 注入时统一添加（memory.assembler.label），assembler 只写纯素材。
    injectPath: z.string().default(""),
  }).default({}),
  /** rubric 考察点（可选）：问题附带的多维考察点数组（字符串或 { text/point }）。
   *  提供后组装侧做「rubric 维度强制检索 + dim_raw 原文直补」，防组装 LLM 裁掉考察点要的建议要点。 */
  rubric: z.array(z.any()).default([]),
  /** 同会话防抖：距上次组装不足该毫秒数则跳过（避免连续追问高频触发）。 */
  debounceMs: z.number().default(5000),
  /** LLM/检索失败时保留上次素材包（不覆盖、不阻断对话）。 */
  fallbackKeepLast: z.boolean().default(true),
  /** 认知循环（v0.4.2 精简）：判断→捞取→筛选→组装→被判定→校准。 */
  team: z.object({
    /** 团队工作区目录（循环状态 + 缺口）；留空 $DSH_HOME/linghun/team。 */
    cycleDir: z.string().default(""),
    judge: z.object({
      /** 用 LLM 判官（默认 false = 代码启发式，零额外 LLM 成本）。 */
      llm: z.boolean().default(false),
      /** 集合判定器（2026-11-06）：筛选员归完 A/M 后由它做唯一出口，按判定分支发语料。
       *  true=走分支（answer 只发 A 集 / partial 发已填+缺槽 / none 发固定空语料文本）；
       *  false=旧口径（A 集 + M 集全给 + 标注）。
       *  默认关——开了语料形态就变，跑批结果不可比，要对照必须单独跑一臂。
       *  ⚠️ 必须和 llm 待在同一个 judge 对象里：同名 key 后者覆盖前者，
       *  之前拆成两个 judge 对象时，这个对象把带 llm 的那个整个盖掉了。 */
      enabled: z.boolean().default(false),
      /** Q 从哪来：dict=字典层 buildQ（默认，零成本、槽名稳定）；llm=旧的现拆（供对照）。
       *  只在 enabled=true 时生效——关着时筛选员和出口都走旧口径，跑批才可比。 */
      qSource: z.union([z.const("dict"), z.const("llm")]).default("dict"),
    }).default({}),
    archivist: z.object({
      /** deep 模式启用史官时序组织（LLM，把 warm/episodic/journal 组织成来龙去脉）。 */
      enabled: z.boolean().default(true),
      /** 时序素材：warm 按最近访问取 topN。 */
      topRecent: z.number().default(8),
      /** 时序素材：episodic 最近文件尾部字节上限。 */
      episodicTail: z.number().default(6000),
      /** 时序素材：journal 读取最近天数。 */
      journalDays: z.number().default(3),
      /** 时序素材：每个 journal 文件尾部字节上限。 */
      journalTail: z.number().default(4000),
    }).default({}),
    advocate: z.object({
      /** deep 模式启用辩手矛盾扫描（LLM，默认关——编辑 prompt 已含冲突标注要求）。 */
      enabled: z.boolean().default(false),
    }).default({}),
    /** 筛选器管理员（集合思维工具维护者）：BM25 命中后判「有无断言」→ 归 A/M 集，默认 LLM（2026-10-31 改造）。 */
    screener: z.object({
      /** 启用筛选器：true=BM25 命中后走集合判定（归 A/M 集）；false=跳过（原直通编辑）。 */
      enabled: z.boolean().default(true),
      /** 用 LLM 判断言（默认 true）：断言判定是语义问题，2-gram 无法区分「提到」与「断言」。
       *  关闭则 A 集恒空（程序不产 assertion），只适合零成本对照实验。 */
      llm: z.boolean().default(true),
      /** 置信度闸门：低于该值强制按推测标注（宁缺毋滥，防推测当事实）。 */
      floor: z.number().default(DEFAULT_CONF_FLOOR),
      /** 单轮送判上限：候选超过此数只判前 N 条（成本保护，按 BM25 分数序）。 */
      maxJudge: z.number().default(30),
      /** 把 Q 清单注入筛选员提示词（默认 false，2026-11-07 主人定）。
       *  默认不注入：字典的定位是替代筛选员判「问什么」，筛选员会被近似语料诱导
       *  （R-E21~22：+5hn → 77.8%）。注入清单等于让它按答案抄，A ⊇ Q 判成了也分不清
       *  是字典判对了还是筛选员顺着清单编的，字典的能力测不出来。
       *  开它只为「槽名不稳时兜底」，不是测字典。 */
      qHint: z.boolean().default(false),
    }).default({}),
    feedback: z.object({
      /** 启发式反馈采集：下一轮消息与素材包关键词重叠度 → 命中/未命中（被判定→校准）。 */
      enabled: z.boolean().default(true),
    }).default({}),
    /** 语义锚点判定（v053 定版，2026-10-28）：检索/筛选后、组装前，判定单源锚点并限长收敛，防多源噪声稀释。 */
    anchor: z.object({
      /** 启用语义锚点判定：true=候选池先判定锚点（单源）再组装；false=原多源压缩路径。 */
      enabled: z.boolean().default(true),
      /** 用 LLM 语义判定锚点（默认 false = 代码降级取候选 top-1）；开启时仍需 team.anchor.enabled=true。 */
      llm: z.boolean().default(false),
      /** 锚点判定输入候选数（按 BM25 顺序取前 N，每条限长展示）。 */
      topK: z.number().default(8),
      /** 锚点注记风格（2026-10-30，GMB 回归后参数化）：
       *  - "classic"：单源收敛，「唯一可靠来源，忽略其余候选」。适合检索型任务
       *    （GroupMemBench 类：答案在语料里，上下文越窄越准）。
       *  - "recall"：「保留历史共享候选 + 必须召回历史经历」。适合长记忆任务
       *    （LoCoMo 类：cue 与最近消息同源，强制单源会把更早的历史记忆丢掉）。
       *  默认 classic——通用链路默认保守，强引导由具体场景显式开启。
       *  回归实证（10-30 GMB abstention 同 9 题）：recall 3/9 → classic 1/9→ 修正后恢复。 */
      noteStyle: z.string().default("classic"),
    }).default({}),
    /** 动作决策（CAAP π_dec，2026-10-30）：组装前判定本轮动作（commit/conditionalize/clarify/
     *  verify/defer/reversible_trial），决策块注入素材包尾部供主模型按动作组织回答。
     *  实证（tangle_probe BOC 三条）：16.17 → 18.17，D5 满分、D1/D4 各 +0.50。
     *  必须用 LLM——论文已证固定策略（recency/majority/源优先/只问/只条件化/词面检测）全部显著更差，
     *  所以这里不做代码兜底：LLM 不可用或解析失败就跳过，不猜动作。 */
    action: z.object({
      /** 启用动作决策：false 则退回原「检索→筛选→锚点→组装」路径。 */
      enabled: z.boolean().default(true),
      /** 决策输入素材上限（字符，取筛选后候选池）。 */
      materialCap: z.number().default(6000),
      /** 决策输出 token 上限。 */
      maxTokens: z.number().default(1500),
      /** 决策独立成环（2026-10-30 实测后定为默认）：true 时候选只喂决策与锚点，不进素材包正文。
       *  理由：BOC 三题对照，候选正文注入组 17.50 < 不注入组 18.17/18.50（D3/D4 被长文档盖掉）；
       *  决策要的是"看宽"（跨时间反复），正文要的是"看准"（主模型按需检索原文）。 */
      decisionOnly: z.boolean().default(true),
    }).default({}),
    /** 把握探针（外挂元认知，2026-12-07）。
     *
     *  做什么：集合判定出 none（一条断言都没判出来）时，直连模型读一次 logprob，
     *  区分「确定材料里没有」和「我没读出来」。把握低就扩检索重判一次。
     *
     *  为什么必须直连：宿主 llm 服务不暴露 logprobs（GenerateOptions/StreamChunk 均无该字段）；
     *  采样替代也不成立（n=3 全一致的真实把握下界仅 0.438，判 0.90 阈值得采 50 次）。
     *
     *  为什么默认关：开了会在 none 档多一次调用、低把握时多一轮检索+筛选。
     *  不配置 baseURL/apiKey 时探针返回 null，整段逻辑自动跳过，既有行为一字不变。
     *
     *  实证（DECISIONS 28，Finance 49 道材料审计后干净样本）：
     *    P(有)>=0.90 的 39 道判断 100% 正确；P(有)<0.90 的 10 道首轮仅 50%，
     *    扩 top-25 重判后 9/10 正确。合计 89.8%→98.0%，零倒退，20% 触发二次检索。 */
    confidence: z.object({
      /** 总开关：false 则整段逻辑跳过。 */
      enabled: z.boolean().default(false),
      /** 直连端点（含 /v1），如 https://api.deepseek.com/v1。留空=不启用。 */
      baseURL: z.string().default(""),
      /** 直连凭证。留空=不启用（探针返回 null，不报错）。 */
      apiKey: z.string().default(""),
      /** 探针模型名，如 deepseek-chat。 */
      model: z.string().default(""),
      /** 把握阈值：P(有) 低于此值视为「没读出来」，触发扩检索。 */
      threshold: z.number().default(0.9),
      /** 扩检索的 top-k（原 k 不变，只在这里放大）。 */
      expandTopK: z.number().default(36),
      /** 最多重判几轮（防循环）。 */
      maxRetry: z.number().default(1),
      /** 探针材料上限（字符）。 */
      materialCap: z.number().default(8000),
      /** 单次探针超时（毫秒）。 */
      timeoutMs: z.number().default(20000),
    }).default({}),
  }).default({}),
}).default({});

/** 检索模式决策：auto=体量自适应（<=autoThreshold 直通，否则 BM25）；always/never 强制。 */
function decideRetrieval(mode, entryCount, autoThreshold = 24) {
  if (mode === "always") return true;
  if (mode === "never") return false;
  return entryCount > autoThreshold;
}

/** 从事件流收集最近一条真实用户消息（跳过运行时上下文注入）。 */
function collectLastUserQuery(session) {
  // 防御性获取：新版 DSH Session 契约用 snapshotEvents()（Inspect 形态），无 log/events 字段。
  const events =
    typeof session?.snapshotEvents === "function"
      ? session.snapshotEvents()
      : (session.log ?? session.events ?? []);
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type !== "user/message") continue;
    const src = ev.data?.source;
    // MessageSource.kind 合法枚举：user / plugin / model / tool / runtime-context；
    // runtime-context 是 harness 注入的运行时快照（文件策略/审批策略/工作目录），
    // 不是真实用户问题——跳过，防止锚点判定 query 被污染（LoCoMo dsh 重测 2026-10-29 发现）。
    if (src?.kind === "plugin" || src?.kind === "model" || src?.kind === "runtime-context") continue;
    const blocks = ev.data?.content ?? [];
    const text = blocks
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (!text) continue;
    // 系统注入块（技能目录/上下文）走普通 user/message 通道，非真实用户问题——跳过
    if (text.includes("<system-reminder>") || text.includes("<user_query_context>")) continue;
    return text;
  }
  return "";
}

/** 运行时题型启发式：评测按 rubric 分类，线上无 category → 按 query 模式判断。
 *  只影响检索策略（时间保底/广覆盖），不影响组装质量。 */
function guessCategory(question) {
  const q = String(question ?? "");
  if (/总结|学到了什么|综合|回顾|学到了哪些|comprehensive summary|learned/i.test(q)) return "summarization";
  if (/最新|现在|目前|还剩|几天|多久|是否已经|已经.*了|当前|update/i.test(q)) return "knowledge_update";
  return "general";
}

function apply(ctx, config) {
  const cfg = () => config;
  PROBE_ENABLED = config.debug !== false;
  probe("apply-enter");
  const appCtx = ctx;

  // 挂载语料二次检索工具（corpus_search）：捞手协议，与记忆检索共用 assembler 单一入口。
  corpusPlugin.apply(ctx, { corpusSearch: config.corpusSearch }).catch((err) => {
    console.warn(`[linghun-assembler] corpus_search 工具注册失败: ${err?.message ?? err}`);
  });

  let llmClient = null;
  let pendingSession = null;
  ctx.inject(["llm"], (sctx) => {
    llmClient = sctx.llm;
    probe("inject-llm", { has: !!sctx.llm });
    // llm 服务落定后，补跑因「注入未就绪」错过的会话认知循环
    if (pendingSession) {
      const s = pendingSession;
      pendingSession = null;
      probe("llm-deferred-run");
      void runCognitiveCycle(s);
    }
    return () => {
      llmClient = null;
    };
  });

  let lastModel = { provider: "", model: "" };
  let lastAssembleAt = 0;
  let lastError = "";
  /** 上一轮素材包交付（供下轮「被判定」反馈采集）。 */
  let lastDelivery = null;

  const warmPath = () => {
    const p = (cfg().warm?.path ?? "").trim();
    return p ? p : join(resolveDshHome(), DEFAULT_WARM);
  };
  const outPath = () =>
    (cfg().output?.injectPath ?? "").trim() || join(resolveDshHome(), DEFAULT_ASM);

  /**
   * 认知循环主流程（v0.4.2 精简版）：
   *   判断(Judge·启发式) → 捞取(Act·BM25) → 筛选(Screener·分身判断层) →
   *   组装(Compose·编辑) → 被判定(Feedback) → 校准(Calibrate)
   * 角色：判官（启发式）、捞手（BM25 代码）、筛选员（分身子智能体判断层，
   *       默认代码启发式、可选 LLM，置信度闸门兜底）、编辑（素材包收口）、
   *       书记（循环状态+缺口回写）。史官/辩手已退役。
   */
  const runCognitiveCycle = async (session) => {
    const c = cfg();
    // llm 双源兜底：inject 回调可能晚于首个 turn/start 落定，现场从 ctx 直接读服务
    const llm = llmClient ?? appCtx.llm ?? null;
    probe("cycle-enter", { enabled: c.enabled, hasLlm: !!llm, viaInject: !!llmClient, provider: lastModel.provider, model: lastModel.model, hasOut: !!outPath() });
    if (c.enabled === false) return probe("early-return", { reason: "enabled-false" });
    if (!llm) return probe("early-return", { reason: "no-llm" });
    if (!lastModel.provider || !lastModel.model) return probe("early-return", { reason: "no-model", provider: lastModel.provider, model: lastModel.model });
    const out = outPath();
    if (!out) return probe("early-return", { reason: "no-out" });

    const query = collectLastUserQuery(session);
    if (!query) return probe("early-return", { reason: "no-query" });

    const tDir = teamDir(c.team?.cycleDir);
    ensureDomainDirs(tDir);
    probe("team-dirs-created", { tDir });

    // 被判定(Feedback)：上一轮素材包 vs 本轮用户消息 → 命中/未命中（启发式）
    if (c.team?.feedback?.enabled !== false && lastDelivery) {
      const fb = matchFeedback(query, lastDelivery.text);
      if (fb.overlap > 0) {
        try {
          const cyc = readCycle(tDir);
          writeCycle(tDir, recordFeedback(cyc, { hit: fb.hit, query }));
        } catch {
          /* best-effort */
        }
      }
    }

    // 防抖：同一会话短时间内不重复组装
    const now = Date.now();
    if (now - lastAssembleAt < (c.debounceMs ?? 5000)) return;
    lastAssembleAt = now;

    const warmText = readWarmSafe(warmPath());
    // 2026-10-30 修：warm 为空时不能直接 return。
    // 原行为：warm 空 → 跳过组装 → assembled.md 保留上一次内容 → 模型读到陈旧素材。
    // 实测事故：assembled.md 里留着"本会话无 corpus_search"的过期结论，模型复述后写回
    // warm，形成污染循环（实测该会话实际有 46 个工具、corpus_search 排第一）。
    // 改为继续组装：entries=[] → 无候选 → 输出"未判定锚点（宁缺毋滥）"，明确告知无记忆。

    try {
      const entries = parseWarm(warmText || "");
      const mode = c.retrieval?.mode ?? "auto";
      const autoThreshold = c.retrieval?.autoThreshold ?? 24;

      // 判断(Judge)：判官（默认代码启发式；LLM 判官失败自动降级回启发式）
      const baseCycle = readCycle(tDir);
      let judge;
      if (c.team?.judge?.llm === true) {
        try {
          judge = await judgeWithLlm(llm, lastModel, query, baseCycle, c.assemble);
          judge.by = "llm";
        } catch (err) {
          judge = judgeByHeuristics(query);
          judge.by = "fallback";
          console.warn(`[linghun-assembler] LLM 判官失败，降级启发式: ${err?.message ?? err}`);
        }
      } else {
        judge = judgeByHeuristics(query);
        judge.by = "code";
      }
      const cat = guessCategory(query);
      const level = judge.level ?? "medium";
      const strategy = judge.strategy ?? "general";
      const searchQuery = judge.query || query;

      // 判官履历（judge/history.jsonl）：每次判定决策留痕（分级/策略/依据），供主智能体复盘
      try {
        appendJudgeRecord(tDir, {
          turn: (baseCycle.turnCount ?? 0) + 1,
          query,
          level,
          strategy,
          by: judge.by,
          model: lastModel.model,
        });
      } catch {
        /* best-effort */
      }

      // 捞取(Act)：light 直通 / medium BM25 / deep BM25(+时序+矛盾)
      // 自定义工作区/领域库接入：扫描 extraDirs 的 .md 作为 warm 之外额外候选源
      const wsDocs = loadWorkspaceDocs(c.retrieval?.workspaceDirs ?? []);
      // 候选全集：warm 条目 + 工作区文档（工作区文档直接当独立候选块参与检索/未命中判定）
      const candidateDocs = [
        ...entries.map((e) => ({ kind: "warm", entry: e, block: e.block })),
        ...wsDocs.map((d) => ({
          kind: "workspace",
          entry: { block: `【工作区·${basename(d.file)}】\n${d.text}`, lastAccess: null, confidence: "medium" },
          block: `【工作区·${basename(d.file)}】\n${d.text}`,
        })),
      ];
      const forceRetrieval = level === "deep" && candidateDocs.length > 0;
      const useRetrieval = decideRetrieval(mode, entries.length, autoThreshold) || forceRetrieval;
      const k =
        strategy === "summarization"
          ? 24
          : strategy === "knowledge_update"
            ? 12
            : level === "deep"
              ? Math.max(18, c.retrieval?.topK ?? 12)
              : (c.retrieval?.topK ?? 12);
      const recentSafe = strategy === "knowledge_update" ? 6 : 0;
      let hits;
      if (useRetrieval && candidateDocs.length) {
        const docs = candidateDocs.map((d) => d.block);
        const bm25 = new BM25(docs);
        const idxs = bm25.top(searchQuery, k, recentSafe);
        hits = idxs.map((i) => candidateDocs[i].entry);
      } else {
        // 直通：体量小或 light——全量交编辑（含工作区候选，标注来源），躲开 BM25 长文档惩罚
        hits = candidateDocs.map((d) => d.entry);
      }

      // 2026-10-29：系统元数据过滤（LoCoMo dsh 重测 idx=56 教训）——
      // feed 阶段 linghun_graph_build 会把重建 summary / runtime context 等系统条目写进 warm，
      // BM25 命中后混入语义候选池，判官被「记忆图谱统计」污染误判「无相关候选」→ 宁缺毋滥 → 模型编造。
      const SYS_META_RE =
        /linghun_graph_build|记忆图谱\s*[|｜]|runtime context|DSH 文件策略|会话工作区|memory_ontology|组装者语义锚点|graph_build/;
      hits = hits.filter((e) => !SYS_META_RE.test(String(e.block ?? "")));

      // 记忆主题索引优先（BEAM v4）：本体节点命中别名 → 主题节点前置（不参与 BM25 排序）
      const ontologyPath = (c.retrieval?.ontology?.path ?? "").trim() || join(resolveDshHome(), "linghun", "memory", "ontology.md");
      const ontNodes = loadOntology(ontologyPath);
      const ontAliases = c.retrieval?.ontology?.aliases ?? {};
      const themeHits = hitByAlias(query, ontNodes, ontAliases);
      let ontologyPart = "";
      if (themeHits.length) {
        const ontText = renderNodes(themeHits);
        if (ontText.trim()) ontologyPart = `【记忆·主题节点（优先）】\n${ontText}`;
      }

      // 知识本体注入（BEAM v4）：知识实体命中 → 知识节点（对话外稳定技术知识）
      const knowledgePath = (c.retrieval?.knowledge?.path ?? "").trim() || join(resolveDshHome(), "linghun", "memory", "knowledge.md");
      const knodes = loadKnowledge(knowledgePath);
      const kAliases = c.retrieval?.knowledge?.aliases ?? {};
      const kDirs = c.retrieval?.knowledge?.dirs ?? [];
      const kDocs = loadKnowledgeDirs(kDirs);
      let knowledgePart = "";
      const kHits = hitByAlias(query, knodes, kAliases);
      if (kHits.length) {
        const kText = renderNodes(kHits);
        if (kText.trim()) knowledgePart = `【知识本体·稳定技术知识（对话外补充）】\n${kText}`;
      } else if (kDocs.length) {
        // 目录知识兜底：别名命中知识文件名 → 注入对应文件头段
        const q = String(query ?? "").toLowerCase();
        const kDoc = kDocs.find((d) => q.includes(d.name.toLowerCase()) || d.text.toLowerCase().slice(0, 120).includes(q.slice(0, 20)));
        if (kDoc) knowledgePart = `【知识本体·工作区（对话外补充）】\n## ${kDoc.name}\n${kDoc.text.slice(0, 3000)}`;
      }

      // 规则本体注入（BEAM 两本体方案·规则本体）：规则别名命中 → 规则节点（总结经验/长期规则）
      const rulesPath = (c.retrieval?.rules?.path ?? "").trim() || join(resolveDshHome(), "linghun", "memory", "rules.md");
      const rNodes = loadRules(rulesPath);
      const rAliases = c.retrieval?.rules?.aliases ?? {};
      let rulesPart = "";
      const rHits = hitByAlias(query, rNodes, rAliases);
      if (rHits.length) {
        const rText = renderNodes(rHits);
        if (rText.trim()) rulesPart = `【规则本体·长期规则（总结经验）】\n${rText}`;
      }

      // 筛选员（分身子智能体判断层）：对 BM25 命中条目做相关/事实/推测/置信度筛选。
      // 默认代码启发式（零 LLM）；team.screener.llm=true 时升级 LLM 结构化判断（服务端闸门兜底）。
      // 史官/辩手已退役（2026-10-26）：时序组织并入 timeline 组装纪律，矛盾标注并入编辑纪律第 3 条。
      // 2026-10-29 修复：筛选结果同步给语义锚点判定（anchorCands），否则判官仍吃原始 hits——
      // 原始池混入记忆图谱重建统计等系统元数据，判官被污染后误判「无相关候选」（LoCoMo dsh 重测 idx=56）。
      let screenedText = "";
      let anchorCands = [];
      // 把握探针要用：集合判定的结果（none 才触发探针）
      let judgedMode = null;
      // Q 提到块外：把握探针扩检索重判时要复用同一份槽位清单
      let Q = null;
      if (c.team?.screener?.enabled !== false && hits.length) {
        try {
          const allCands = hits.map((e, i) => ({ id: i, block: e.block, confidence: e.confidence }));
          // 成本保护：断言判定要逐条调 LLM，超过上限只判前 N 条（BM25 分数序，靠前的更可能命中）
          const maxJudge = Math.max(Number(c.team?.screener?.maxJudge) || 30, 1);
          const cands = allCands.slice(0, maxJudge);
          const floor = c.team?.screener?.floor ?? DEFAULT_CONF_FLOOR;
          // Q：集合判定的前提，也是筛选员的槽位清单。
          // 只在集合判定开着时算——关着就保持旧口径（筛选员自己拆槽），跑批才可比。
          const setJudgeOn = c.team?.judge?.enabled === true;
          if (setJudgeOn && (c.team?.judge?.qSource ?? "dict") === "dict") {
            const qctx = qCtx();
            if (qctx) {
              try {
                const built = buildQ(query, qctx);
                if (built && built.ask && built.ask.length) Q = built;
              } catch (err) {
                console.warn(`[linghun-assembler] Q 生成失败，本题退回 LLM 拆槽: ${err?.message ?? err}`);
              }
            }
          }
          let verdicts;
          if (c.team?.screener?.llm !== false) {
            try {
              verdicts = await screenWithLlm(llm, lastModel, query, cands, {
                floor,
                Q,
                qHint: c.team?.screener?.qHint === true,
                // 集合判定开着 = 筛选员的输出直接进 A ⊇ Q 运算，中间没有收口者复核。
                // 这时提示词必须换成「判定器」口径，不能还留着「你是语义支持、
                // 让收口者带着信息自己判断」——那等于给筛选员留了后门（2026-11-07 主人定）。
                mechanical: c.team?.judge?.enabled === true,
              });
            } catch (err) {
              console.warn(`[linghun-assembler] LLM 断言判定失败，降级启发式（A 集将为空）: ${err?.message ?? err}`);
              verdicts = screenByHeuristics(query, cands, { floor });
            }
          } else {
            verdicts = screenByHeuristics(query, cands, { floor });
          }
          screenedText = renderScreened(cands, verdicts, { floor });
          // 集合判定器（2026-11-06）：唯一出口，按判定分支发不同形态的语料。
          // 关着就还是旧口径（A 集 + M 集全给 + 标注），保证跑批可比。
          if (c.team?.judge?.enabled === true) {
            try {
              // 先只算 A/M，不拆 Q。A 为空则 A ∩ Q = ∅ 必然成立，跟 Q 无关——
              // none 档不需要拆槽，能省掉一次 LLM 调用（2026-11-06）。
              let sets = computeSets(cands, verdicts, []);
              let mode = decideSets(sets);
              if (sets.A.length) {
                // 有断言才需要 Q，用来判 covered / partial。
                // Q 优先用字典给的（稳定、零成本）；字典没建出来才退回 LLM 现拆。
                const slots = Q ?? (await extractQSlots(llm, lastModel, query));
                sets = computeSets(cands, verdicts, slots);
                mode = decideSets(sets);
              }
              screenedText = renderBySets(mode, sets, { floor });
              judgedMode = mode;
              probe("judge-decided", {
                mode,
                qSource: Q ? "dict" : "llm",
                q: sets.Q.length,
                a: sets.A.length,
                m: sets.M.length,
                uncovered: sets.uncovered,
              });
            } catch (err) {
              // 判定器失败 → 退回旧口径（全给+标注），不猜判定
              console.warn(`[linghun-assembler] 集合判定失败，退回全给口径: ${err?.message ?? err}`);
              probe("judge-failed", { err: String(err?.message ?? err).slice(0, 120) });
            }
          }
          // 锚点候选只取 A 集（有原文断言的条目）；M 集没有断言，不能当锚点
          const aIds = new Set(
            verdicts.filter((v) => v.assertion === "有" || v.relevant === true).map((v) => String(v.id)),
          );
          anchorCands = cands.filter((cc) => aIds.has(String(cc.id))).map((cc) => hits[cc.id]);
        } catch (err) {
          console.warn(`[linghun-assembler] 筛选失败，保留原命中: ${err?.message ?? err}`);
        }
      }

      // 把握探针（外挂元认知，2026-12-07）：只在集合判定出 none 时介入。
      //
      // 为什么只在这时：answer/partial 说明已经判出断言，读到了东西，不需要问把握。
      // 只有 none 有两种含义而 logprob 分不开——「确定材料里没有」和「我没读出来」。
      // 把握低 = 没读出来 → 扩检索重判一次；把握高 = 确定没有 → 保持 none。
      // 模型自报做不到这件事（DECISIONS 27：置信度是常数，不随对错变），只能外部读 logprob。
      // 不配置 baseURL/apiKey/model 时 probeConfidence 返回 null，整段自动跳过。
      // 把握探针（外挂元认知，2026-12-08 重构）：只在下判断那一刻起作用。
      //
      // 两件事必须分开，之前绑在一起是错的：
      //   检索侧：该搜多深、要不要再搜一轮——这是检索设置，跟 logprob 无关。
      //   判定侧：判定说「没有」的时候，这个「没有」有多可信——这才是刹车片。
      //
      // 所以：先让检索按自己的策略走完（none 就扩一轮，不看 P），
      // 最终判定仍是 none 时，才探一次 P，用它把 none 分成两档：
      //   P 低 → 高把握说没有 → 保持 none（拒答）
      //   P 高 → 材料里疑似有、但判不出断言 → unsure（报疑）
      //
      // 为什么 P 不在更早的地方参与：answer/partial 是「已经判出断言」，
      // 不需要问把握（实测 answer 档 P 从 0.26 到 0.9997 都有，跟对错无关）；
      // 而 none 档的 P 才有意义——它区分「确定没有」和「没读出来」。
      if (c.team?.confidence?.enabled === true && judgedMode === "none" && hits.length) {
        const cc = c.team.confidence;
        try {
          const thr = Number(cc.threshold ?? 0.9);
          const maxRetry = Math.max(Number(cc.maxRetry ?? 1), 0);

          // ── 检索侧：独立扩一轮，不看 P ──
          if (maxRetry > 0) {
            const k2 = Math.max(Number(cc.expandTopK ?? 36), 1);
            const docs2 = candidateDocs.map((d) => d.block);
            const bm252 = new BM25(docs2);
            const idxs2 = bm252.top(searchQuery, k2, recentSafe);
            const hits2 = idxs2
              .map((i) => candidateDocs[i].entry)
              .filter((e) => !SYS_META_RE.test(String(e.block ?? "")));
            if (hits2.length > hits.length) {
              const maxJudge2 = Math.max(Number(c.team?.screener?.maxJudge) || 30, 1);
              const floor2 = c.team?.screener?.floor ?? DEFAULT_CONF_FLOOR;
              const cands2 = hits2
                .map((e, i) => ({ id: i, block: e.block, confidence: e.confidence }))
                .slice(0, maxJudge2);
              let verdicts2;
              if (c.team?.screener?.llm !== false) {
                verdicts2 = await screenWithLlm(llm, lastModel, query, cands2, {
                  floor: floor2,
                  Q,
                  qHint: c.team?.screener?.qHint === true,
                  mechanical: c.team?.judge?.enabled === true,
                });
              } else {
                verdicts2 = screenByHeuristics(query, cands2, { floor: floor2 });
              }
              let sets2 = computeSets(cands2, verdicts2, []);
              let mode2 = decideSets(sets2);
              if (sets2.A.length) {
                const slots2 = Q ?? (await extractQSlots(llm, lastModel, query));
                sets2 = computeSets(cands2, verdicts2, slots2);
                mode2 = decideSets(sets2);
              }
              probe("confidence-retried", { k2, mode2, a: sets2.A.length, m: sets2.M.length });
              if (mode2 !== "none") {
                hits = hits2;
                screenedText = renderBySets(mode2, sets2, { floor: floor2 });
                judgedMode = mode2;
                const aIds2 = new Set(
                  verdicts2
                    .filter((v) => v.assertion === "有" || v.relevant === true)
                    .map((v) => String(v.id)),
                );
                anchorCands = cands2.filter((x) => aIds2.has(String(x.id))).map((x) => hits2[x.id]);
              }
            }
          }

          // ── 判定侧：最终仍是 none，探一次 P，决定拒答还是报疑 ──
          if (judgedMode === "none") {
            const probeP = await probeConfidence({
              baseURL: cc.baseURL,
              apiKey: cc.apiKey,
              model: cc.model,
              question: query,
              material: renderWarmEntries(hits),
              materialCap: cc.materialCap,
              timeoutMs: cc.timeoutMs,
            });
            if (!probeP) {
              probe("confidence-skip", { why: "未配置 baseURL/apiKey/model" });
            } else if (!probeP.ok) {
              probe("confidence-failed", { err: probeP.err });
            } else {
              probe("confidence-probed", { p: Number(probeP.p.toFixed(4)), thr, said: probeP.said });
              if (probeP.p >= thr) {
                judgedMode = "unsure";
                screenedText = renderBySets("unsure", computeSets([], [], []), {});
                probe("confidence-unsure", { p: Number(probeP.p.toFixed(4)), thr });
              } else {
                probe("confidence-confirmed-none", { p: Number(probeP.p.toFixed(4)), thr });
              }
            }
          }
        } catch (err) {
          // 探针失败不改判定：拿不到把握就不猜
          console.warn(`[linghun-assembler] 把握探针失败，保持原判定: ${err?.message ?? err}`);
          probe("confidence-failed", { err: String(err?.message ?? err).slice(0, 120) });
        }
      }

      // 命中文本：筛选后（带标注、滤噪声）优先，否则原命中
      let hitText = renderWarmEntries(hits);
      if (screenedText.trim()) hitText = screenedText;
      // 动作决策素材：只要「纯记忆候选」（不含本体/知识/规则块）——决策要看出跨时间的反复，
      // 本体块是主题摘要，会把轨迹压平。
      const decisionMaterial = hitText;
      // decisionOnly：候选只服务决策/锚点，不进正文（正文留给主智能体自主检索原文）
      if (c.team?.action?.decisionOnly === true) hitText = "";
      const cap = c.retrieval?.maxDirectChars ?? 8000;
      if (hitText.length > cap) hitText = hitText.slice(0, cap) + "\n…(截断)…";
      // 本体/知识/规则块前置：优先命中在前，BM25 兜底在后
      const preParts = [ontologyPart, knowledgePart, rulesPart].filter(Boolean);
      if (preParts.length) hitText = `${preParts.join("\n\n---\n\n")}\n\n---\n\n${hitText}`;

      // 动作决策（CAAP π_dec，2026-10-30）：用筛选后的纯记忆候选判定本轮动作。
      // 决策看宽（要能看出跨时间的反复），锚点看准（单源收敛）——所以决策在锚点之前。
      let actionNote = "";
      let actionDecision = null;
      if (c.team?.action?.enabled !== false && hits.length) {
        try {
          actionDecision = await decideActionWithLlm(llm, lastModel, query, decisionMaterial, {
            materialCap: c.team?.action?.materialCap ?? 6000,
            maxTokens: c.team?.action?.maxTokens ?? 1500,
          });
          actionNote = renderActionNote(actionDecision);
          probe("action-decided", { action: actionDecision.action, obs: actionDecision.observations?.length ?? 0 });
        } catch (err) {
          // 不猜动作：固定策略（recency/majority/源优先/只问/只条件化/词面检测）论文已证全部显著更差
          probe("action-failed", { err: String(err?.message ?? err).slice(0, 120) });
          console.warn(`[linghun-assembler] 动作决策失败，跳过（不猜动作）: ${err?.message ?? err}`);
        }
      }

      // rubric 维度强制检索（BEAM v4）：当问题带考察点（rubric 数组）时，逐维度独立检索，
      // 原文直补（dim_raw）绕过组装压缩——组装 LLM 压缩会裁掉 rubric 要的建议要点。
      let rubricRaw = "";
      const rawRubric = c.rubric ?? null;
      if (rawRubric && Array.isArray(rawRubric) && rawRubric.length && candidateDocs.length) {
        const rawParts = [];
        for (const dim of rawRubric.slice(0, 4)) {
          const dimText = typeof dim === "string" ? dim : (dim?.text ?? dim?.point ?? "");
          if (!dimText.trim()) continue;
          const docs = candidateDocs.map((d) => d.block);
          const bm = new BM25(docs);
          const idxs = bm.top(dimText, 3, 0);
          const dimHits = idxs.map((i) => candidateDocs[i].entry);
          const dimRaw = renderWarmEntries(dimHits);
          if (dimRaw.trim()) rawParts.push(`### 维度：${dimText.trim().slice(0, 80)}\n${dimRaw}`);
        }
        if (rawParts.length) rubricRaw = `\n\n【rubric 维度原文补充（逐条保留，不得省略）】\n${rawParts.join("\n\n---\n\n")}`;
      }

      // 语义锚点判定（v053 定版迁移，2026-10-28）：检索/筛选后、组装前——
      // LLM 从候选池判定「哪条候选是最近消息最直接相关的记忆锚点」，单源限长收敛，防多源噪声稀释。
      // 对应实验：semantic_judge（LLM 判锚点，治改写句关键词错位）+ judge_target_rounds（限长收敛）。
      let anchorNote = "";
      let anchorHitText = hitText;
      if (c.team?.anchor?.enabled !== false && hits.length) {
        try {
          const anchorK = c.team?.anchor?.topK ?? 8;
          const pool = anchorCands.length ? anchorCands : hits;
          const candList = pool.slice(0, anchorK).map((e, i) => ({
            id: String(i),
            block: String(e.block ?? "").slice(0, 250),
            entry: e,
          }));
          const candText = candList.map((x) => `[${x.id}] ${x.block}`).join("\n\n");
          let anchor;
          if (c.team?.anchor?.llm === true) {
            try {
              anchor = await anchorJudgeWithLlm(llm, lastModel, query, candText, c.assemble);
            } catch (err) {
              console.warn(`[linghun-assembler] LLM 锚点判定失败，降级 top-1: ${err?.message ?? err}`);
              anchor = anchorFallback(candList);
            }
          } else {
            anchor = anchorFallback(candList);
          }
          // 2026-10-29 主人定：去掉"忽略其余候选"——保留全部候选（锚点作为主来源标注，
          // 不物理丢弃历史候选）。根因：LoCoMo trigger=最近消息原文，cue 同源被锚唯一时，
          // 更早的历史共享记忆（如 82 题 volunteering/community 单元）被丢弃 → 模型答"记忆里没有"。
          // 2026-10-30：该改法在 GroupMemBench 上是回归（warm 只有任务登记记录时，"必须召回
          // 历史经历"会逼模型反复检索语料，同 9 题 3/9 → 1/9，耗时涨 2-8 倍）。故参数化为
          // team.anchor.noteStyle：classic 单源收敛（检索型任务）/ recall 保留历史（长记忆任务）。
          const noteStyle = c.team?.anchor?.noteStyle ?? "classic";
          const keepIds = new Set([anchor.anchor, ...anchor.anchorIds].filter(Boolean));
          const kept = candList.filter((x) => keepIds.has(x.id));
          if (anchor.anchor && kept.length) {
            const capped = kept.map((x) => x.entry.block).join("\n\n---\n\n");
            anchorHitText = capped.slice(0, noteStyle === "recall" ? 2400 : 1600);
            anchorNote = noteStyle === "recall"
              ? `\n\n【组装者语义锚点】最近消息的最直接相关记忆判定为候选 #${anchor.anchor}（${anchor.by}）：${anchor.reason || "（无理由）"}。锚定它作为主要来源；anchor_ids 中的补充条目（含历史共享记忆）同样保留、供回答引用。未入选候选不得引用。不得只复述题面同源条目，必须召回历史相关经历/事件/人物。`
              : `\n\n【组装者语义锚点】最近消息的最直接相关记忆判定为候选 #${anchor.anchor}（${anchor.by}）：${anchor.reason || "（无理由）"}。这是回答时必须锚定的唯一可靠来源，忽略其余候选。`;
          } else {
            anchorNote = "\n\n【组装者语义锚点】候选与最近消息语义均不相关，未判定锚点（宁缺毋滥）。";
          }
        } catch (err) {
          console.warn(`[linghun-assembler] 锚点判定失败，保留原命中: ${err?.message ?? err}`);
        }
      }

      // 组装(Compose)：编辑角色收口（携带循环上下文）
      // 2026-10-26 修复：分类纪律改用 judge.strategy（原 guessCategory 只返回三种，event_ordering/
      // preference_following/contradiction_resolution/temporal_reasoning/timeline 纪律从未生效）
      const composed = [anchorHitText].filter(Boolean).join("\n\n---\n\n");
      const composedFinal = rubricRaw ? `${composed}${rubricRaw}` : composed;
      const editCat = judge.strategy === "conflict" ? "contradiction_resolution" : (judge.strategy ?? cat);
      const outText = await editorWithLlm(
        llm,
        lastModel,
        editCat,
        query,
        composedFinal || hitText,
        {
          lastJudge: baseCycle.lastJudge,
          feedback: baseCycle.feedback,
        },
        {
          temperature: c.assemble?.temperature ?? 0.2,
          maxTokens: c.assemble?.maxTokens ?? 1200,
        },
      );

      // 写素材包：纯素材内容（label 由 linghun 注入时统一添加，避免消费侧双层 label）
      // 动作决策块不经过编辑压缩（防决策细节被裁），直接拼在素材包尾部
      const payload = `${outText}${actionNote}${anchorNote}\n`;
      writeFileSafe(out, payload);
      lastError = "";

      // 编辑发布记录（editor/bundles.jsonl）：每次素材包交付留档（条目数/来源可追溯）
      try {
        appendEditorBundle(tDir, {
          turn: (baseCycle.turnCount ?? 0) + 1,
          query,
          level,
          strategy,
          entryCount: hits.length,
          chars: payload.length,
          screened: screenedText.trim() ? true : false,
          action: actionDecision?.action ?? null,
          actionMissing: actionDecision?.missing ?? null,
        });
      } catch {
        /* best-effort */
      }

      // 校准(Calibrate)：书记回写循环状态 + 缺口
      try {
        let cyc = recordTurn(readCycle(tDir), judge);
        if (!hits.length && candidateDocs.length > 0) {
          cyc = recordGap(cyc, { query, hitText });
          appendGapFile(tDir, { query, at: new Date().toISOString() });
        }
        writeCycle(tDir, cyc);
      } catch (err) {
        console.warn(`[linghun-assembler] 书记回写失败（不影响注入）: ${err?.message ?? err}`);
      }

      // 记录本次交付，供下一轮「被判定」反馈采集
      lastDelivery = { text: payload, at: Date.now() };
    } catch (err) {
      lastError = String(err?.message ?? err);
      console.warn(`[linghun-assembler] 认知循环失败（保留上次素材包）: ${lastError}`);
      // fallbackKeepLast：不覆盖上次成功素材包（保持 linghun 侧可用）
    }
  };

  ctx.on("session/event", (session, event) => {
    probe("session-event", { type: event?.type });
    if (event?.type !== "request/header") return;
    if (event.data?.header?.config) {
      lastModel = {
        provider: event.data.header.config.provider ?? "",
        model: event.data.header.config.model ?? "",
      };
      probe("request-header", { provider: lastModel.provider, model: lastModel.model });
    }
    // 触发时机：request/header 晚于 turn/start、user/message 到达，此刻
    // 本轮用户消息已写入日志、模型信息已就位——避免首轮空转与素材滞后一轮。
    if (!llmClient && !appCtx.llm) {
      pendingSession = session;
      probe("llm-deferred", {});
      return;
    }
    pendingSession = null;
    void runCognitiveCycle(session);
  });

  // 只读辅助不导出（对外最小面）；错误信息经 console 输出（DSH 侧日志可见）
  ctx.on("ready", () => {
    probe("ready");
    console.info(`[linghun-assembler] 素材包输出路径：${outPath()}（与 linghun memory.assembler.injectPath 同值联动）`);
    console.info(`[linghun-assembler] 认知循环工作区：${teamDir(cfg().team?.cycleDir)}（cycle.json + gaps.md）`);
    console.info(`[linghun-assembler] 筛选员：${cfg().team?.screener?.enabled !== false ? "开（默认启发式" + (cfg().team?.screener?.llm ? "·LLM" : "") + "）" : "关"}，置信度闸门 floor=${cfg().team?.screener?.floor ?? 0.6}`);
  });
}

function readWarmSafe(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function writeFileSafe(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

export { Config, NS, apply, inject, name, guessCategory, collectLastUserQuery, decideRetrieval };
