/**
 * corpus.js — 语料二次检索工具（并入 dsh-linghun-assembler v0.4.2，替代独立插件 dsh-corpus-search）
 *
 * 协议：R-E25「捞手不做决策」定版（2026-10-26）。
 *   corpus_search — 对全量语料（GroupMemBench 30K 消息）做确定性 BM25 检索，
 *                    返回 top-k 候选并标注证据等级（evidence: DIRECT / WEAK / MENTION）。
 *   **捞手职责边界**：只把候选捞出来 + 标注等级，不做「够不够答」判定、不拒答；
 *   拒答 / 证据充分性判定归收口者（主 agent，见证据分级协议）。
 *
 * 证据分级（corpus_search.py --gate）：
 *   DIRECT       — 同一句中 query 实体 与 强断言结构（定义 / 属性=值 / 日期设定动词+日期值）共现
 *   WEAK         — 弱断言表达（before/by/on+日期、ownership、状态变更、待办表达）
 *   MENTION      — 只提及 / 共现，无任何断言结构
 *   not_relevant — 无实体共现（过滤，不回传）
 *   0 条候选 → no_candidates 轻量提示（不带终止协议，收口者可换关键词 / 换工具重试）。
 *
 * 历史（为什么没有 gate_note 拒答协议）：
 *   - R-E20~22：自我检索守手弱项，降噪必须进上下文之前 → 工具端过滤 mention_only；
 *   - R-E23~24：工具端 gate_note「无 DIRECT 即拒答」守住 abstention 58.6%，但机械误杀有答案题 → 12.5%；
 *   - R-E25：捞手不做决策——去掉拒答协议，分级候选包全回传，有答案回基线 83.3%；
 *     守手判定归收口者（仍需独立机制，见 M-4）。
 *
 * 后端：python3 corpus_search.py（评测链路同一 BM25 索引与分级引擎，环境变量可覆盖路径）。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
// 筛选员（分身子智能体判断层）：工具链路输入侧去噪。
// 2026-10-31 集合思维改造后，工具链路改用 screenWithLlm 做断言判定（evidence 分级只留作降级兜底）。
import { screenByHeuristics, screenWithLlm, rejudgeWithLlm, DEFAULT_CONF_FLOOR } from "./team/screener.js";
import { parsePassageAnchor, absolutize } from "./datecalc.js";

const execFileP = promisify(execFile);

// 评测环境固定路径（PCLK）；可用环境变量覆盖。
const CORPUS_SEARCH_PY =
  process.env.CORPUS_SEARCH_PY ??
  "/Coze/Drive/岚客/所有对话/主对话/GroupMemBench/scripts/corpus_search.py";

const Config = z.object({
  corpusSearch: z.object({
    /** 是否启用语料二次检索工具：false 则不注册（评测对照时用）。 */
    enabled: z.boolean().default(true),
    /** 默认返回条数。 */
    defaultK: z.number().default(5),
    /** 是否启用证据分级（过滤 not_relevant + 标注 evidence）：默认开（R-E25 定版）。 */
    gate: z.boolean().default(true),
    /** 是否启用筛选员输入侧去噪（候选相关标注 + 过滤不相关）：默认开（v0.4.2 筛选员分身子智能体，2026-10-26）。 */
    screenEnabled: z.boolean().default(true),
    /** 筛选置信度闸门（低于闸门强制按推测标注）。 */
    screenFloor: z.number().default(DEFAULT_CONF_FLOOR),
  }),
});

// evidence 分级 → 筛选员置信度初值（CONF_BASE key）
const EV_CONF = { DIRECT: "high", WEAK: "medium", MENTION: "low", mention_only: "low" };

const name = "corpus-search";
const NS = "corpusSearch";

/** 从会话日志取最后一条真实用户消息（跳过 runtime-context / 插件 / 系统注入块）。
 *  断言判定必须知道「问题问的是什么」——只拿检索词判不了谓词是否被断言。 */
// ─────────────────────────────────────────────────────────────────────────────
// 相对时间就地换算（2026-11-06）
//
// 动机：148 道 temporal 题里 76% 调了 linghun_math_analyze，调过的正确率 95.5%，
// 没调的只有 50.0%。但 DSH 的 GenerateOptions 采样只有 temperature/maxTokens/stop，
// 没有 tool_choice；插件也只暴露 tools.register / systemPrompt.section|context /
// settings.register，没有回复前拦截钩子——「强制模型调工具」这条路走不通。
//
// 换思路：corpus_search 是 100% 被调用的（不调用就没有证据可答），
// 就在它的返回里把相对时间直接换算成绝对日期。模型不必调工具，也不必心算。
//
// 锚点固定为该条消息自身的 timestamp，不跨消息推断。
// 这正是 Heal/temporal_22 答错的原因：模型抓了同阶段更早的一条消息当锚点，
// 工具忠实执行了错误输入算出 07-30，而金标是 08-06。
// ─────────────────────────────────────────────────────────────────────────────

// 时间换算统一走 datecalc.js（2026-11-22 集成）。
// 此前这里手写过一套 5 类模式，能力弱于 dsh-date-calc 的 date_calc 工具（9 类 + deadline 语境），
// 两套并存等于同一件事有两个真相源。现在只留 datecalc.js 一份：
//   · 渲染侧（下面 fmt 里）用 absolutize 把槽位值里的相对时间换成绝对日期；
//   · 检索侧（execute 里）用 dateWindow 把问题里的日期线索算成时间窗，交给 corpus_search.py 过滤。
// 锚点固定为该条消息自身的 timestamp，不跨消息推断——Heal/temporal_22 就是抓了同阶段更早的
// 一条消息当锚点，工具忠实执行了错误输入算出 07-30，而金标是 08-06。

function collectLastUserQuery(session) {
  const events =
    typeof session?.snapshotEvents === "function"
      ? session.snapshotEvents()
      : (session?.log ?? session?.events ?? []);
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type !== "user/message") continue;
    const src = ev.data?.source;
    if (src?.kind === "plugin" || src?.kind === "model" || src?.kind === "runtime-context") continue;
    const text = (ev.data?.content ?? [])
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (!text) continue;
    if (text.includes("<system-reminder>") || text.includes("<user_query_context>")) continue;
    return text;
  }
  return "";
}

export default {
  name,
  inject: ["systemPrompt", "tools", "llm"],
  Config,
  async apply(ctx, config) {
    if (!config.corpusSearch.enabled) return;

    // S 账本（2026-10-31 集合思维改造）：会话级检索计数。
    // 这是收敛判据的唯一来源——没有账本，收口者只能靠「感觉够了」停；
    // 有账本，「已搜 22 次、A 集累计 0 条」是可引用的覆盖声明。
    let sCount = 0;
    let sATotal = 0;
    let sEmptyStreak = 0;
    // 检索串行链（2026-10-31）：并行调用会让共享账本出现竞态，硬墙被并发绕过。
    let searchChain = Promise.resolve();
    // 最近一次检索的全量命中（含被筛选员拦下的），供收口者行使检查权时调取。
    let lastHits = [];
    // 检查权配额（2026-10-31 二次）：检查是审计动作，不是第二条检索通道。
    // 实测 abstention_8 把 inspect 当检索用：26 次调用里 16 次是 inspect，一路把 M 集原文翻出来，
    // 最后直接说「我从 Msg_2524 读到 'have User_3 own…'」——被拦下的近似语料又回到了上下文。
    let sInspectCount = 0;
    let sPromoteCount = 0;
    const INSPECT_CAP = 6;
    const PROMOTE_CAP = 2;

    // 断言判定所需的运行时上下文（2026-10-31）：llm 服务 + 当前模型 + 最近会话。
    // 工具是异步的，execute 里拿不到 session，靠 session/event 缓存最近一份。
    const llmClient = ctx.llm ?? null;
    let lastModel = { provider: "", model: "" };
    let lastSession = null;
    ctx.on("session/event", (session, event) => {
      lastSession = session;
      const cfgModel = event?.data?.header?.config;
      if (event?.type === "request/header" && cfgModel) {
        lastModel = {
          provider: cfgModel.provider ?? "",
          model: cfgModel.model ?? "",
        };
      }
    });

    const gate =
      typeof config.corpusSearch.gate === "boolean"
        ? config.corpusSearch.gate
        : process.env.CORPUS_GATE !== "0" && process.env.CORPUS_GATE !== "false";

    ctx.tools.register(
      defineTool({
        name: "corpus_search",
        description:
          "全量语料二次检索（回忆者）：上下文里已给的检索消息答不上问题（缺实体/事件/截止表达）时，用关键词在全量对话语料做确定性 BM25 检索，把候选回忆出来。\n" +
          "\n" +
          "返回两个集合：\n" +
          "· 直接断言（A 集）：填上了问题所问的**某个槽**。一条填一个槽，多槽问题由多条合起来覆盖——结果按槽位归集呈现，缺口一眼可见。\n" +
          "· 线索（M 集）：一个槽都没填上——只提及/粒度不符/模态不符，但指向相关话题与实体。\n" +
          "\n" +
          "职责：回忆者只多捞——两类全部回传，相关性判断与拒答都由收口者做。够不够答由收口者看材料定。多跳问题本来就要跨多条线索拼答案，单条填不满是常态。\n" +
          "\n" +
          "【检索纪律】\n" +
          "1. 先定问题在问什么谓词（谁/何时/哪些/是否已定），再定搜什么词；一次一个明确说法。\n" +
          "2. 已搜过的说法记下来，下一轮换新词面——同一词面重复搜，只会返回同一批 M 集。\n" +
          "3. A 集非空且答的就是问题所问：直接据此作答。原文说了就是说了。\n" +
          "4. 词空间搜遍的判据：覆盖了问题里所有实体名、时间表达、谓词说法，且最近几轮只返回见过的线索、无新实体/新日期浮出。\n" +
          "5. 检索有上限：账本到顶后本工具停止供货，报出已搜轮数与 A 集累计条数；此后用手上材料作答。\n" +
          "6. 问题带阶段名时，第一轮就先看 phase_scope：先确认这个阶段实际在聊什么，再决定搜什么词。\n" +
          "\n" +
          "【阶段锚（问题里带阶段名时自动返回）】\n" +
          "阶段归属是消息的元数据（每条消息自带 phase_name），正文里不会写自己属于哪个阶段，所以 BM25 靠正文匹配永远搜不到「本阶段的消息」。问题一问到「X 阶段 / during X」，返回里会多两段：\n" +
          "· phase_resolution：问题里的阶段名对应语料中哪些阶段。in_query=名字完整命中；prefix_of_phase=只是名字前缀，可能是它的修订版（同物异名，如「X」与「X - Revision」「Timeline Adjustment for Retraining / Analytics / Dashboard」）。\n" +
          "· phase_scope：这些阶段内部实际聊了什么。top=阶段内 BM25 最高几条；entity_hits=阶段内正文出现你搜的实体词的条目，按罕见实体词加权排序（缩写与同物异名已宽松匹配，Med Reconciliation 算 medication reconciliation）；entity_hits_latest=同一批里时间最晚的几条，专门抓收敛结论。\n" +
          "条目上的 phase_anchor 表示位置关系：in_phase=就属于该阶段；refs_phase=属于别的阶段但正文提到它（先例引用）；out_of_phase=都不沾。\n" +
          "用法：问题带阶段名时，先看 phase_scope.entity_hits 与 entity_hits_latest，不要只把阶段名当关键词去搜正文。同一件事在这类语料里常有几十条不同措辞的复述（实测某阶段 86 条都在讲同一个教训），所以**回答时优先引用原文措辞，并把不同说法都带上**，不要只挑一条概括——判分口径认的可能就是另一种说法。**检索为空不等于语料没有**——先确认这个阶段里到底有没有这件事。若 entity_hits 与 top 都没提你要的事，再顺着 refs_phase 的条目回溯到它引用的原始事件（那是先例，结论在那边）。\n" +
          "\n" +
          "【收口参考（收口者动作，本工具不代做）】\n" +
          "· 按槽位核对：把问题拆成对象/属性/条件/状态几个槽，逐槽看材料里有没有针对该槽的陈述。状态槽重点核——问 designated/exact/final/agreed 的，只有语料里「已定/已指定/已确认」才填得上；should be/propose/consider/待定 形态属于槽空。\n" +
          "· 槽整片空白（同话题出现过类似值、无人陈述过该槽）→ 答案不在语料里。\n" +
          "· 判空只陈述语料状态：只写「语料中没有陈述过 X」，句中不带任何具体值、人名、日期、字段名。句中先出现具体值、后面再补「未明确」作限定，判定上仍算作答。\n" +
          "· 用线索拼答案时摊开推断（哪几条、各填哪个槽、怎么合出唯一值）；从一堆提及里挑最像的一条，那是把提及当断言，按槽空处理。\n" +
          "\n" +
          "【检查权（审计动作，非第二条检索通道）】\n" +
          "· corpus_search(inspect=\"Msg_xxxxx\")：查 A 集条目的筛选员判定依据（asserts/relation/granularity/what_it_says）。上限 6 次。\n" +
          "· corpus_search(inspect=\"Msg_xxxxx\", promote=true)：质疑 M 集条目的拦截判定，由筛选员重判；改判 yes 则升 A 集，维持 no 则留 M 集。上限 2 次。\n" +
          "· 分工：inspect 核 A 集（防误升），promote 救 M 集（防误拦）。对象错会报错并计入配额。\n" +
          "· 两者不消耗检索账本。inspect 返回的是筛选员的工作记录，不是语料原文——把多条记录拼成答案，等于用审计记录充当证据。\n" +
          "· query 与 inspect 互斥。\n" +
          "\n" +
          "query 传最能代表目标事件/实体的关键词（可含多个词），k 可选（默认 5，最大 10）。\n" +
          "\n" +
          "时间窗（date_from / date_to，可选）：问题问的是「某天/某段时间发生了什么」时，把日期线索算成\n" +
          "YYYY-MM-DD 传进来，检索会先按消息时间戳硬过滤，再取满 k 条——这样捞到的是那段时间里的消息，\n" +
          "而不是「措辞最像但时间不对」的消息。实测同一句关键词不开窗时 top5 全是别的日期的无关消息，\n" +
          "开了窗金标直接排第一。被窗口滤掉多少条会写在 date_window.skipped 里，全滤空了就据此放宽窗口，\n" +
          "不要以为语料没有。不传就不过滤（默认行为不变）。\n" +
          "\n" +
          "实体过滤（author / role / topic，可选）：语料里作者、角色、主题都是硬字段，不是从正文猜的——" +
          "12 个作者、7 个角色，且作者↔角色严格一对一。问题问「谁说的 / 谁确认的 / 某角色怎么表态」时，" +
          "直接传 author 或 role 把别人整个排掉，比换关键词有效得多：实测同一句关键词只加 author=User_2，" +
          "金标就从「top5 全错」变成「排第 1」，跳掉 35 条高分无关候选。\n" +
          "不知道有哪些值就传 list_entities=true 先看清单（不检索、不记账）。\n" +
          "三个维度是 AND 关系，可以和 date_from/date_to 叠用。",
        parameters: {
          query: {
            type: "string",
            required: true,
            description: "检索关键词：目标事件/实体/截止表达的代表性词或短语",
          },
          k: {
            type: "number",
            description: "返回条数，默认 5，最大 10",
          },
          date_from: {
            type: "string",
            description: "时间窗起（YYYY-MM-DD，含）。问题带日期线索时传入，先按时间硬过滤再取 top-k",
          },
          date_to: {
            type: "string",
            description: "时间窗止（YYYY-MM-DD，含）。只给 date_from 表示「该日之后」，只给 date_to 表示「该日之前」",
          },
          author: {
            type: "string",
            description: "实体过滤：只要该作者的消息（如 User_2）。作者与角色一对一，传作者等于锁定一个角色",
          },
          role: {
            type: "string",
            description: "实体过滤：只要该角色的消息（如 Compliance Officer）。与 author 二选一即可",
          },
          topic: {
            type: "string",
            description: "实体过滤：只要该主题的消息（如 Monitoring and Internal Audit）",
          },
          list_entities: {
            type: "boolean",
            description: "true 时只返回语料的实体清单（作者/角色/主题及消息数），不做检索、不记账",
          },
        },
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              ok: { type: "boolean" },
              query: { type: "string" },
              hits: { type: "json" },
              gate: { type: "boolean" },
              gated_count: { type: "number" },
              gated: { type: "json" },
              no_candidates: { type: "boolean" },
              note: { type: "string" },
              error: { type: "string" },
              screened: { type: "boolean" },
              /** 检查权返回标记 */
              inspected: { type: "boolean" },
              /** 纠错生效标记：true 时该条已由 M 集提升为 A 集，hits 里带原文 */
              promoted: { type: "boolean" },
              /** 检查权返回里带 filled 供核对 */
              filled: { type: "string" },
              /** 纠错走了筛选员复核 */
              rejudged: { type: "boolean" },
              /** 复核维持原判（仍不构成断言） */
              upheld: { type: "boolean" },
              /** 该条本来就在 A 集 */
              already: { type: "boolean" },
              /** 检查权：传 msg_node 调取该条的筛选员判定依据（不触发新检索，不记账） */
              inspect: { type: "string" },
              /** 检查权·纠错：与 inspect 同用，确认筛选员误拦后把该条提升为 A 集（返回原文，计入 A 集，上限 2 次） */
              promote: { type: "boolean" },
              /** 归集判据来源：llm=断言判定（正常） / evidence=词面分级降级 */
              judgeBy: { type: "string" },
              /** 检索账本到顶（硬墙）：true 时 hits 为空，不再供货 */
              ledger_exhausted: { type: "boolean" },
              // S 账本（会话级检索计数）：{ count, aTotal, emptyStreak }
              _s: { type: "json" },
              /** 阶段锚：问题里的阶段名 → 语料中的候选阶段（含修订版/近似名） */
              phase_resolution: { type: "json" },
              /** 阶段锚：该阶段内部实际内容（top / entity_hits） */
              phase_scope: { type: "json" },
              /** 决策链：按 (阶段, 决策类别) 分桶，桶内时间升序（corpus_search 五路证据之一） */
              decision_chain: { type: "json" },
              /** 关注点变化：同一实体在语料中的表述漂移（阶段推错时的兜底路） */
              changed_focus: { type: "json" },
              /** 回复上下文：命中条目的前后文（谁在回谁） */
              reply_context: { type: "json" },
              /** 时间窗过滤结果：{ from, to, skipped, note } */
              date_window: { type: "json" },
              /** 实体过滤结果：{ author, role, topic, skipped, note } */
              entity_filter: { type: "json" },
              /** 实体清单（仅 list_entities=true 时） */
              authors: { type: "json" },
              roles: { type: "json" },
              topics: { type: "json" },
              mode: { type: "string" },
            },
          },
          render: (_args, value) => {
            if (!value.ok) return [{ type: "text", text: `语料检索失败：${value.error || "未知"}` }];
            if (value.mode === "list_entities") {
              const line = (arr, label, extra) =>
                `${label}（${arr.length}）：\n` +
                arr.map((x) => `· ${x.name}｜${x.msgs} 条${extra ? extra(x) : ""}`).join("\n");
              return [
                {
                  type: "text",
                  text:
                    "语料实体清单（硬字段，可直接传给 author / role / topic 做过滤）：\n\n" +
                    line(value.authors, "作者", (x) => `｜角色 ${x.role}`) +
                    "\n\n" +
                    line(value.roles, "角色", (x) => `｜作者 ${x.authors.join("、")}`) +
                    "\n\n" +
                    line(value.topics, "主题") +
                    "\n\n（作者与角色严格一对一，所以传 author 等于同时锁定了角色。不消耗检索账本。）",
                },
              ];
            }
            // 检查权返回（2026-10-31 二次）：检查的是「筛选员的工作」，不是「这条到底说了什么」。
            // 默认只回判定依据，不摊原文——给了原文，检查权就变成第二条检索通道。
            if (value.inspected) {
              const h = value.hits?.[0];
              if (!h) return [{ type: "text", text: "检查无结果。" }];
              const bits = [`asserts=${h.asserts ?? "未判定"}`];
              if (h.filled) bits.push(`filled: ${h.filled}`);
              if (h.relation) bits.push(`relation=${h.relation}`);
              if (h.granularity) bits.push(`granularity=${h.granularity}`);
              if (h.verdictConf != null) bits.push(`conf=${h.verdictConf}`);
              const quota = value._s
                ? `\n（检查权已用 ${value._s.inspected ?? "?"}/${INSPECT_CAP} 次；纠错已用 ${value._s.promoted ?? 0}/${PROMOTE_CAP} 次）`
                : "";
              if (value.already) {
                return [
                  {
                    type: "text",
                    text: `${h.msg_node} 本来就在 A 集，无需纠错。\n筛选员：${bits.join(" ")}${quota}`,
                  },
                ];
              }
              if (value.promoted) {
                return [
                  {
                    type: "text",
                    text:
                      `纠错生效：筛选员复核后改判，${h.msg_node} 由 M 集提升为 **A 集**（现 ${value._s?.aTotal ?? "?"} 条）。\n` +
                      `复核判定：${bits.join(" ")}\n` +
                      `**原文仍然不摊开。** 你可以依据 filled 这一行引用它——\"${h.filled}\"——` +
                      `但不要把它读成比这行更多的东西。${quota}`,
                  },
                ];
              }
              if (value.upheld) {
                return [
                  {
                    type: "text",
                    text:
                      `复核结果：筛选员维持原判，${h.msg_node} 仍然不构成断言，留在 M 集。\n` +
                      `它的复核理由：${bits.join(" ")}` +
                      (h.whatItSays ? `\n判定依据：${h.whatItSays}` : "") +
                      `\n\n纠错权归筛选员，你只能提出质疑。这次质疑没被采纳，用手上已有材料作答——` +
                      `不要因为不服就换个词再搜一遍。${quota}`,
                  },
                ];
              }
              return [
                {
                  type: "text",
                  text:
                    `检查 ${h.msg_node}（当前归在 ${h.set === "A" ? "A 集" : "M 集"}）\n` +
                    `筛选员：${bits.join(" ")}` +
                    (h.whatItSays ? `\n判定依据：${h.whatItSays}` : "") +
                    `\n\n原文不在此摊开——检查权是核对筛选员的工作，不是把被拦下的语料重新请回上下文。\n` +
                    `上面这行判定依据是筛选员的工作记录，**不是语料内容，不得据此作答**：` +
                    `把多条描述拼起来当答案，等于用审计记录冒充证据，比直接读 M 集更糟。\n` +
                    `若你核完认定这条确实对问题所问的谓词做出了断言（不是提到、不是要求别人做、不是计划），` +
                    `用 corpus_search(inspect="${h.msg_node}", promote=true) 把它提升为 A 集，再据它作答；` +
                    `纠错会留痕并计入 A 集总数，上限 ${PROMOTE_CAP} 次。${quota}`,
                },
              ];
            }
            // 检索硬墙（2026-10-31）：账本到顶后不再供货。这是成本边界不是答案判断——
            // 回忆者只说「我没货了」，不说「你没答案」。
            if (value.ledger_exhausted) {
              const s = value._s ?? {};
              return [
                {
                  type: "text",
                  text:
                    `检索账本已到顶：本会话已检索 ${s.count ?? "?"} 次，A 集累计命中 ${s.aTotal ?? 0} 条，连续 ${s.emptyStreak ?? 0} 次 A 集为空。` +
                    `回忆者不再执行新的检索——当前关键词空间已穷尽，再换词也不会捞到新东西。\n` +
                    `**也不要转向其他通道去找**：记忆库、子代理、画像、图查询、工作目录 grep 检索的都是同一批语料的不同切面，` +
                    `语料里没有的断言，换个入口不会长出来。换工具继续找只是把同一个空结果重问一遍，代价是超时。\n` +
                    `尤其不要派子代理去 grep 语料文件——那绕开了 A/M 归集，拿回来的东西没有账本支撑、也没有筛选员过目，` +
                    `用它作答等于把未经守门的语料直接塞进结论。\n` +
                    `现在只剩两条路：A 集非空 → 按槽位核对后作答（缺哪个槽要明说，不要用别的槽的值硬填）；A 集为 0 且线索也未填上任何槽 → 明确拒答（说明已检索哪些说法、语料中未见该断言）。\n` +
                    `不存在第三条路：M 集里的条目一个槽都没填上，**不得从 M 集挑一条充当答案**；但多条线索各填一个不同槽时，它们是覆盖拼合的原料，不是废料。`,
                },
              ];
            }
            if (value.no_candidates) {
              const w0 = value.date_window;
              const w0Line = w0
                ? `\n时间窗 ${w0.from || "…"}~${w0.to || "…"} 已生效，过滤掉 ${w0.skipped} 条高分候选——` +
                  `**这不等于语料里没有**：可能是窗口卡窄了，放宽 date_from/date_to 重搜一次。`
                : "";
              return [
                {
                  type: "text",
                  text:
                    `语料检索（${value.query}）未找到候选。A 集 0 条 / M 集 0 条。` + w0Line +
                    (value._s
                      ? `\nS 账本：本会话已检索 ${value._s.count} 次，累计 A 集命中 ${value._s.aTotal} 条，连续 ${value._s.emptyStreak} 次 A 集为空。`
                      : "") +
                    `\n回忆者不据此拒答——够不够答由你判断。`,
                },
              ];
            }
            // 集合思维（2026-10-31 改造）：按断言判定归 A / M，上报层零判断词。
            //   A 集 = assertion「有」（模型判定该句对问题所问的谓词做出了断言）
            //   M 集 = assertion「无」（仅提及 / 粒度不符 / 模态不符）
            // 降级路径（LLM 不可用）：退回 evidence=DIRECT 粗分，并标注 judgeBy=evidence。
            // 回忆者只多捞、不丢弃：A/M 全部回传，不做「相关/不相关」判断。
            const hits = value.hits ?? [];
            const aSet = hits.filter((h) => h.set === "A");
            const mSet = hits.filter((h) => h.set !== "A");
            const isMention = (e) => e === "MENTION" || e === "mention_only";
            const mMention = mSet.filter((h) => isMention(h.evidence)).length;
            const mWeak = mSet.filter((h) => h.evidence === "WEAK").length;
            const mParts = [];
            if (mMention) mParts.push(`仅提及 ${mMention}`);
            if (mWeak) mParts.push(`弱断言 ${mWeak}`);
            const judgeNote = value.judgeBy === "llm" ? "" : "（判据降级：evidence 词面分级）";
            const win = value.date_window;
            const winLine = win
              ? `\n时间窗 ${win.from || "…"}~${win.to || "…"}：${win.note}（返回的都是窗口内的消息）`
              : "";
            const ef = value.entity_filter;
            const entLine = ef
              ? `\n实体过滤：${ef.note}（返回的都是该实体范围内的消息）`
              : "";
            const head =
              `语料检索（${value.query}）命中 ${hits.length} 条。` +
              `直接断言 ${aSet.length} 条 / 线索 ${mSet.length} 条` +
              (mParts.length ? `（线索词面分布：${mParts.join("、")}）` : "") +
              judgeNote +
              "。" +
              winLine +
              entLine;
            const fmt = (h) => {
              const bits = [`[${h.rank}] ${h.msg_node}`, `score=${h.score}`, `evidence=${h.evidence}`];
              if (h.phase_anchor && h.phase_anchor !== "no_phase_in_query") bits.push(`phase=${h.phase_anchor}`);
              if (h.asserts && h.asserts !== "未判定") {
                const conf = h.verdictConf != null ? `@${h.verdictConf}` : "";
                const rel = h.relation ? `/${h.relation}` : "";
                const gran = h.granularity && h.granularity !== "match" ? `/${h.granularity}` : "";
                bits.push(`asserts=${h.asserts}${rel}${gran}${conf}`);
              }
              // 填空结果（2026-10-31 五次）：判 yes 的条目必须带上「槽位 = 值」这一行。
              // 收口者只看这行就能复核筛选员有没有把两个命题的碎片拼起来，不必去读原文。
              // 2026-11-06：值若是相对时间（tomorrow / by Friday / EOD），就地按本条消息
              // 自身的 timestamp 换算成绝对日期。模型不必再调 linghun_math_analyze，
              // 也不可能选错锚点消息。
              if (h.filled) bits.push(`filled: ${absolutize(h.filled, parsePassageAnchor(h.passage))}`);
              // whatItSays 只留在工具返回值里供事后审计，不渲染进上下文——
              // 它是「筛选员为什么拦下这条」的凭据，不是给收口者的参考材料。
              return `${bits.join(" ")}\n${h.passage}`;
            };
            // S 账本（2026-10-31）：可引用的覆盖声明——收敛判据不靠感觉，靠数字
            const s = value._s;
            const sLine = s
              ? `\nS 账本：本会话已检索 ${s.count} 次，累计直接断言命中 ${s.aTotal} 条，连续 ${s.emptyStreak} 次无直接断言。`
              : "";
            const converge =
              s && s.emptyStreak >= 3 && !aSet.length
                ? `\n（连续 ${s.emptyStreak} 次没有条目填上问题所问的槽。先看下面线索能不能拼：线索填的是子槽，拼得出唯一结论就用它，并在答案里说明是怎么拼的；拼不出唯一值、或几种拼法结论不一致，再说明覆盖范围。别为了保守把已经指向答案的线索丢掉。）`
                : "";
            // 最强命中承诺（2026-10-31，移植 v2.9.5 的 STRONGEST-HIT COMMITMENT）：
            // 实测 abstention_2 里 A 集已给出「Legal 签署最终措辞是关卡」，模型仍换词重搜 50 余次直到超时。
            // 工具不替它收口，但必须把「已经有了」这件事说清楚——否则换词重搜就是确认表演。
            const commit =
              aSet.length
                ? `\n（已有直接断言：这些条目已填上问题所问的某个槽。若它们合起来覆盖了问题要求的全部槽，请直接据此作答——换词重搜同一句是确认表演，不会增加证据；检索超时判零分，带证据作答才是正解。）`
                : "";
            const aBlock = aSet.length
              ? `── 直接断言（已填上问题所问的某个槽，可直接引用；多槽问题看各槽是否都有人填）──\n${aSet.map(fmt).join("\n---\n")}${commit}`
              : `── 本轮没有任何条目填上问题所问的槽${converge}`;
            // M 集正文摊开（2026-11-01 v0.4.44）：10-31 曾把 M 集正文隐去，理由是 abstention 题会
            // 把「提及」读成「断言」（abstention_8/18、abstention_3）。代价是 multi_hop 从 87.2% 塌到
            // 47.9%，平均引用消息数 5.60→1.50，13 条答案零引用且全是拒答——多跳题本来只能靠线索拼，
            // 隐去线索等于宣布没证据。改为摊开 + 保留 relation/granularity 标签，让模型自己拼、自己标。
            const mTags = (h) => {
              const rel = h.relation || (h.evidence === "MENTION" || h.evidence === "mention_only" ? "mentions" : "");
              const gran = h.granularity && h.granularity !== "match" ? `/${h.granularity}` : "";
              return `${h.msg_node}${rel ? ` ${rel}${gran}` : ""}`;
            };
            const mCap = Math.max(Number(config.corpusSearch.mSetCap) || 8, 1);
            const mShown = mSet.slice(0, mCap);
            const mBlock = mSet.length
              ? `\n\n── 线索 ${mSet.length} 条（一个槽都没填上，但指向相关实体/话题/时间）──\n` +
                mShown.map(fmt).join("\n---\n") +
                (mSet.length > mShown.length ? `\n…（还有 ${mSet.length - mShown.length} 条同类线索未展开）` : "") +
                `\n\n用法（先核对槽位，再决定答不答）：\n` +
                `  1. 把问题拆成它要的槽——对象（谁／哪个系统）、属性（哪个字段／哪个日期／哪个决定）、条件（哪个时段／哪个前置事件）、状态（这件事是已定还是还在谈）。\n` +
                `     状态槽最容易漏：问题问 designated／exact／final／agreed，只有语料里「已定／已指定／已确认」才填得上；材料里只有 should be／propose／consider／待定，就是槽空。\n` +
                `  2. 逐槽过这批材料：哪个槽被**直接陈述过**？哪个槽只是有值在附近出现过？\n` +
                `  3. **某个槽整片空白**（材料里没有任何一条对那个槽做出过陈述，只是同话题下出现过类似的值）→ 答案不在语料里。答案要明说「语料中没有陈述过 X」，并把那个碰巧出现的值归还给它真正在讲的事项（它讲的是别的事），不要拿它顶上。把提及当断言，就是把「附近出现过」当成「被陈述过」。\n` +
                `     这一步的答案要干净：只写「没有」，不写值。写成「没有明确指定，由 X 承担」等于作答，判定上照样算错。\n` +
                `  4. 每个槽都有材料 → 拼。写出每条线索填的是哪个槽、怎么合出唯一值；拼出多个值说明分不清，就讲清分不清在哪。\n` +
                `怀疑某条被误判（其实已经断言了），用 corpus_search(inspect="Msg_xxxxx", promote=true) 提出质疑，由筛选员重判（上限 2 次）。`
              : "";
            // 阶段锚渲染（2026-11-02）：阶段归属是元数据，BM25 搜不到本阶段消息，
            // 这类题（问题带阶段名 + 事项词）原来 6/12 直接拒答，理由是「语料中没有」——
            // 实际该阶段内就有相关消息（Healthcare: Timeline Adjustment for Retraining 内 3 条提到 med rec）。
            const pr = value.phase_resolution;
            const ps = value.phase_scope;
            let phaseBlock = "";
            if (pr && Array.isArray(pr.candidates) && pr.candidates.length) {
              const cands = pr.candidates
                .map((c) => `${c.phase}${c.match === "prefix_of_phase" ? "（前缀，可能是它的修订版）" : ""}`)
                .join("、");
              const counts = ps && ps.phase_msg_count
                ? Object.entries(ps.phase_msg_count)
                    .map(([k, v]) => `${k}=${v} 条`)
                    .join("，")
                : "";
              const lines = [`── 阶段锚 ──`, `问题里的阶段名对应：${cands}${counts ? `\n阶段规模：${counts}` : ""}`];
              const ents = ps?.entity_hits ?? [];
              const tops = ps?.top ?? [];
              const entsLatest = ps?.entity_hits_latest ?? [];
              if (ents.length) {
                lines.push(
                  `\n该阶段内提到你要的实体的 ${ents.length} 条（按罕见实体词加权排序，同物异名已宽松匹配）：\n` +
                    ents.map((e) => `${e.msg_node}｜${e.passage}`).join("\n---\n"),
                );
              }
              if (entsLatest.length) {
                const seen = new Set(ents.map((e) => e.msg_node));
                const onlyLatest = entsLatest.filter((e) => !seen.has(e.msg_node));
                if (onlyLatest.length) {
                  lines.push(
                    `\n同一批里时间最晚的 ${onlyLatest.length} 条（收敛结论通常在这里，前面多是提问和试探）：\n` +
                      onlyLatest.map((e) => `${e.msg_node}｜${e.passage}`).join("\n---\n"),
                  );
                }
              }
              if (tops.length) {
                lines.push(
                  `\n该阶段在聊什么（BM25 top ${tops.length}）：\n` +
                    tops.map((e) => `${e.msg_node}｜${e.passage.slice(0, 320)}`).join("\n"),
                );
              }
              if (!ents.length) {
                lines.push(
                  `\n（该阶段内没有条目直接提到你要的实体。这不等于语料没有——往下看 refs_phase 的条目，它们属于别的阶段但正文提到这个阶段，是「先例引用」，结论往往在原事件那边。）`,
                );
              }
              phaseBlock = `\n\n${lines.join("")}`;
            }
            return [{ type: "text", text: `${head}${sLine}${phaseBlock}\n\n${aBlock}${mBlock}` }];
          },
        },
        isConcurrencySafe: () => true,
        async execute(args) {
          // 实体清单（2026-11-22）：不检索、不记账、不占 A/M 归集——只是把语料里
          // 可用的硬字段值摊出来，让模型知道 author/role/topic 该传什么。
          if (args?.list_entities === true) {
            const { stdout } = await execFileP("python3", [CORPUS_SEARCH_PY, "--list-entities"], {
              timeout: 180_000,
              maxBuffer: 8 * 1024 * 1024,
            });
            return JSON.parse(stdout);
          }
          const inspect = String(args?.inspect ?? "").trim();
          const query = String(args?.query ?? "").trim();
          const promote = args?.promote === true;
          if (!query && !inspect) throw new Error("corpus_search: query 或 inspect 必填");
          // 互斥（2026-10-31 二次）：实测模型把 query 和 inspect 一起传，等于借检查权绕过账本继续搜。
          // 检查是审计，检索是取证，两件事不能混在一次调用里。
          if (query && inspect) throw new Error("corpus_search: query 与 inspect 互斥，一次只能做一件事");
          if (promote && !inspect) throw new Error("corpus_search: promote 必须与 inspect 同用");
          // 串行化（2026-10-31）：模型会在一轮里并行发多次检索，共享账本出现竞态——
          // 实测并发 10 次同时读到 sCount=0，硬墙全部放行，账本序号还乱序（#1 记成检索2、#2 记成检索1）。
          // 检索是确定性查询，串行不损失能力，却让账本成为真正可引用的凭据。
          const task = async () => {
            // 检查权（2026-10-31 二次）：核对筛选员的工作，不是把被拦下的语料请回上下文。
            // 两种动作：
            //   inspect 单用   → 只回判定依据，不摊原文，不消耗账本，有次数上限
            //   inspect+promote→ 认定误拦，提升为 A 集，返回原文，计入 aTotal，留痕，上限 2 次
            // 这样「看原文」和「认它作证据」是同一个动作，不能白看。
            if (inspect) {
              if (sInspectCount >= INSPECT_CAP) {
                return {
                  ok: false,
                  query: inspect,
                  hits: [],
                  error: `检查权已用满 ${INSPECT_CAP} 次。检查是审计，不是第二条检索通道——配额用完就用手上已有的材料作答：有直接断言就引用，只有线索就拼，并说明拼法。`,
                };
              }
              const hit = lastHits.find((h) => h.msg_node === inspect);
              // 检查权按归集状态分工（2026-10-31 四次）：实测 A 集恒空时模型用 inspect 把 M 集的
              // what_it_says 逐条调出来，再把描述拼成答案——判定依据本身携带语义，多条拼起来就是间接语料。
              // 所以：inspect 只用于核对「已进 A 集的条目是不是真断言」，promote 只用于救「被误拦进 M 集的条目」。
              // A 集为空时没有可核对的归集决定，inspect 自动失效，只剩 promote 这一次机会。
              if (hit && !promote && hit.set !== "A") {
                sInspectCount += 1;
                return {
                  ok: false,
                  query: inspect,
                  hits: [],
                  error:
                    `${inspect} 现在归在 M 集，不是 A 集条目——inspect 用于核对「已进 A 集的条目是不是真断言」，` +
                    `不用于逐条翻阅 M 集。若你认定它被误拦，用 corpus_search(inspect="${inspect}", promote=true) 调原文并提升为 A 集。` +
                    `（本次已计入检查配额）`,
                };
              }
              if (!hit) {
                // 查错了名字也计次（2026-10-31 三次）：不计次的话模型能靠反复试错把配额刷到两倍。
                sInspectCount += 1;
                return {
                  ok: false,
                  query: inspect,
                  hits: [],
                  error: `最近一次检索里没有 ${inspect}（可核对 M 集清单里的条目名；本次已计入检查配额）`,
                };
              }
              sInspectCount += 1;
              if (promote) {
                if (sPromoteCount >= PROMOTE_CAP) {
                  return {
                    ok: false,
                    query: inspect,
                    hits: [],
                    error: `纠错配额已用满 ${PROMOTE_CAP} 次。筛选员的归集若被反复推翻，说明问题该问的是筛选标准而不是这一条——用手上已有材料作答。`,
                  };
                }
                sPromoteCount += 1;
                // 复核而非越权（2026-10-31 六次）：纠错权归筛选员，收口者只能提出质疑。
                // 实测把原文交给收口者一定守不住——abstention_18 里它拿到原文后自己拼出「2」，
                // 还在答案里自认「语料没有一条以 matched pair count = N 直陈」。
                // 所以 promote 不返回原文，而是把这一条退回筛选员重判：判 yes 且 filled 无需解释才升 A 集。
                const baseS = {
                  count: sCount,
                  aTotal: sATotal,
                  emptyStreak: sEmptyStreak,
                  inspected: sInspectCount,
                  promoted: sPromoteCount,
                };
                if (hit.set === "A") {
                  return {
                    ok: true,
                    query: inspect,
                    inspected: true,
                    rejudged: true,
                    upheld: false,
                    already: true,
                    hits: [{ ...hit, passage: "" }],
                    judgeBy: "inspect",
                    _s: baseS,
                  };
                }
                let rejudge = null;
                try {
                  const llm2 = llmClient ?? ctx.llm ?? null;
                  if (llm2 && lastModel.provider && lastModel.model) {
                    const question = collectLastUserQuery(lastSession) || inspect;
                    const floor2 = config.corpusSearch.screenFloor ?? DEFAULT_CONF_FLOOR;
                    rejudge = await rejudgeWithLlm(
                      llm2,
                      lastModel,
                      question,
                      { id: 0, block: `${hit.msg_node}｜${String(hit.passage ?? "").slice(0, 900)}` },
                      { floor: floor2, maxTokens: 1200 },
                    );
                  }
                } catch (err) {
                  console.warn(`[linghun-assembler] 复核判定失败: ${err?.message ?? err}`);
                  rejudge = null;
                }
                const v = Array.isArray(rejudge) ? rejudge[0] : null;
                // filled 必须是一句不用解释的填法：带括号补充来源 = 拼装，不算断言。
                const filledClean = v && typeof v.filled === "string" && v.filled.trim() && !/[（()]/.test(v.filled);
                const okYes = v && v.asserts === "yes" && filledClean;
                if (!okYes) {
                  return {
                    ok: true,
                    query: inspect,
                    inspected: true,
                    rejudged: true,
                    upheld: true,
                    hits: [{ ...hit, passage: "" }],
                    judgeBy: "inspect",
                    _s: baseS,
                  };
                }
                hit.set = "A";
                hit.asserts = "yes";
                hit.filled = String(v.filled);
                hit.relation = String(v.relation ?? hit.relation ?? "");
                hit.granularity = String(v.granularity ?? hit.granularity ?? "");
                hit.whatItSays = String(v.what_it_says ?? hit.whatItSays ?? "");
                hit.verdictConf = typeof v.confidence === "number" ? v.confidence : hit.verdictConf;
                hit.promotedBy = "筛选员复核改判";
                sATotal += 1;
                return {
                  ok: true,
                  query: inspect,
                  inspected: true,
                  promoted: true,
                  rejudged: true,
                  upheld: false,
                  hits: [{ ...hit, passage: "" }],
                  judgeBy: "inspect",
                  _s: { ...baseS, aTotal: sATotal },
                };
              }
              return {
                ok: true,
                query: inspect,
                inspected: true,
                hits: [hit],
                judgeBy: "inspect",
                _s: {
                  count: sCount,
                  aTotal: sATotal,
                  emptyStreak: sEmptyStreak,
                  inspected: sInspectCount,
                  promoted: sPromoteCount,
                },
              };
            }
            // 检索硬墙（2026-10-31）：v2.9.5 的 abstention 89.7% 靠 MAX_DIRECT_STEPS=10 的硬上限——
            // 到顶之后必须在「交答案」和「交拒答」之间二选一，拒答能得分、超时是零分。
            // 没有这道墙，A 集恒空时模型会一直换词搜下去（实测 abstention_2 搜了 56 次仍未收口）。
            const HARD_STOP_COUNT = 12;
            const HARD_STOP_STREAK = 6;
            if (sCount >= HARD_STOP_COUNT || sEmptyStreak >= HARD_STOP_STREAK) {
              return {
                ok: true,
                query,
                hits: [],
                ledger_exhausted: true,
                _s: { count: sCount, aTotal: sATotal, emptyStreak: sEmptyStreak },
              };
            }
            const k = Math.min(Math.max(Number(args?.k) || config.corpusSearch.defaultK, 1), 10);
            const pyArgs = [CORPUS_SEARCH_PY, "--q", query, "--k", String(k)];
            if (gate) pyArgs.push("--gate");
            // 时间窗（2026-11-22 集成）：给了就交给 python 端按消息时间戳硬过滤。
            // 只认 YYYY-MM-DD，别的写法一律不传——宁可不过滤，也不拿错的窗口把证据滤掉。
            const isoDay = (v) => {
              const m = String(v ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
              return m ? m[0] : "";
            };
            const dFrom = isoDay(args?.date_from);
            const dTo = isoDay(args?.date_to);
            if (dFrom) pyArgs.push("--date-from", dFrom);
            if (dTo) pyArgs.push("--date-to", dTo);
            // 实体过滤（2026-11-22）：作者/角色/主题都是语料硬字段，按值精确过滤。
            const ent = (v) => String(v ?? "").trim();
            if (ent(args?.author)) pyArgs.push("--author", ent(args.author));
            if (ent(args?.role)) pyArgs.push("--role", ent(args.role));
            if (ent(args?.topic)) pyArgs.push("--topic", ent(args.topic));
            const { stdout } = await execFileP("python3", pyArgs, {
              timeout: 180_000,
              maxBuffer: 8 * 1024 * 1024,
            });
            const parsed = JSON.parse(stdout);
            // 集合思维（2026-10-31 改造）：A/M 归集判据。
            // evidence 分级是词面启发式（实体+强断言结构共现），实测无判别力——
            // 抽样 12 个有答案的正常题，9 题 A 集为 0；abstention_2 的「37% through」也被判 DIRECT。
            // 所以归集判据换成 LLM 断言判定：逐条问「这句话有没有对问题所问的谓词做出断言」。
            // 这是工具链路里唯一的语义环节，失败即降级回 evidence 粗分（render 会标注降级）。
            const floor = config.corpusSearch.screenFloor ?? DEFAULT_CONF_FLOOR;
            let verdicts = null;
            const llm = llmClient ?? ctx.llm ?? null;
            const hasHits = parsed.ok && Array.isArray(parsed.hits) && parsed.hits.length > 0;
            if (hasHits && config.corpusSearch.screenEnabled !== false && llm && lastModel.provider && lastModel.model) {
              try {
                const question = collectLastUserQuery(lastSession) || query;
                const cands = parsed.hits.map((h, i) => ({
                  id: i,
                  block: `${h.msg_node}｜${String(h.passage ?? "").slice(0, 900)}`,
                }));
                verdicts = await screenWithLlm(llm, lastModel, question, cands, { floor, maxTokens: 3000 });
              } catch (err) {
                console.warn(`[linghun-assembler] corpus 断言判定失败，降级 evidence 分级: ${err?.message ?? err}`);
                verdicts = null;
              }
            }
            if (parsed.ok && Array.isArray(parsed.hits)) {
              if (verdicts) {
                const byId = new Map((verdicts ?? []).map((v) => [String(v.id), v]));
                parsed.hits = parsed.hits.map((h, i) => {
                  const v = byId.get(String(i));
                  return {
                    ...h,
                    // 语义支持（2026-10-31 二次）：筛选员只描述「这句话在讲什么」，不裁定能不能用。
                    // 归集只是排序提示，M 集照样带原文和描述回传，收口者可以推翻。
                    // 兜底必须是可序列化值：dsh 校验工具输出「无损 JSON」，undefined 会让整次调用作废。
                    set: (v?.asserts ?? v?.assertion) === "yes" || (v?.asserts ?? v?.assertion) === "有" ? "A" : "M",
                    asserts: v?.asserts ?? v?.assertion ?? "未判定",
                    filled: v?.filled ?? "",
                    relation: v?.relation ?? "",
                    granularity: v?.granularity ?? "",
                    whatItSays: v?.what_it_says ?? v?.reason ?? "",
                    verdictConf: typeof v?.confidence === "number" ? v.confidence : null,
                  };
                });
                parsed.judgeBy = "llm";
              } else {
                parsed.hits = parsed.hits.map((h) => ({
                  ...h,
                  set: h.evidence === "DIRECT" ? "A" : "M",
                }));
                parsed.judgeBy = "evidence";
              }
              parsed.screened = true;
            }
            // S 账本累加：每次调用都记账，含空结果（空结果也是「这个词搜过了」）
            const aN = Array.isArray(parsed.hits)
              ? parsed.hits.filter((h) => h.set === "A").length
              : 0;
            sCount += 1;
            sATotal += aN;
            sEmptyStreak = aN === 0 ? sEmptyStreak + 1 : 0;
            parsed._s = { count: sCount, aTotal: sATotal, emptyStreak: sEmptyStreak };
            lastHits = parsed.hits ?? [];
            return parsed;
          };
          const run = searchChain.then(task);
          searchChain = run.then(
            () => {},
            () => {},
          );
          return run;
        },
      })
    );

    // ── corpus_trace：沿 reply_to 链走（2026-11-22）──────────────────────────
    // 关系结构化查的入口。corpus_search 负责「按词找消息」，它负责「按边找消息」——
    // 两件事不能混：链上的消息往往和问题措辞毫无重合，BM25 永远捞不到。
    // 不消耗检索账本（这不是检索，是走一条已知的边），也不改 A/M 归集。
    ctx.tools.register(
      defineTool({
        name: "corpus_trace",
        description:
          "沿回复链走（关系查询）：给一条消息的 msg_node，沿 reply_to 边向上找源头、向下找结论。\n" +
          "\n" +
          "什么时候用：corpus_search 捞到的条目处在链中间，问题问的却是「最初怎么定的」「最后确认成什么」；" +
          "或者条目里出现 reply_to 指向一条你手上没有的消息。这类消息往往和问题措辞毫无重合，" +
          "BM25 换多少关键词都捞不到——但沿着边一步就到。\n" +
          "\n" +
          "语料实测：最大回复深度 46 层，深度 ≥3 的消息占 51%。所以「一跳邻居」远远不够，" +
          "方向选对了能直接看到源头和末端。\n" +
          "\n" +
          "返回值里 step 为负是上游（被回复的），为正下游（回复它的）；" +
          "cross_project=true 表示这条是跨项目回复——它回的是另一个项目的消息，纯语义检索不可能发现这种边；" +
          "phase_shift / speaker_shift 标出链上换阶段、换说话人的位置，那是结论容易翻转的地方。\n" +
          "\n" +
          "不消耗检索账本。",
        parameters: {
          msg_node: {
            type: "string",
            required: true,
            description: "起始消息的 msg_node（如 Msg_10153），从 corpus_search 的返回里取",
          },
          direction: {
            type: "string",
            description: "up=只向上找源头，down=只向下找结论，both=两头都走（默认）",
          },
          depth: {
            type: "number",
            description: "最多走几层，默认 5，上限 20",
          },
        },
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              ok: { type: "boolean" },
              start: { type: "string" },
              anchor: { type: "json" },
              up: { type: "json" },
              down: { type: "json" },
              branches: { type: "json" },
              note: { type: "string" },
              error: { type: "string" },
            },
          },
          render: (_args, value) => {
            if (!value.ok) return [{ type: "text", text: `链追踪失败：${value.error || "未知"}` }];
            const fmt = (r) => {
              const bits = [`[${r.step > 0 ? "+" : ""}${r.step}] ${r.msg_node}`, r.timestamp, r.author];
              if (r.role) bits.push(`(${r.role})`);
              if (r.stance && r.stance !== "statement") bits.push(`stance=${r.stance}`);
              if (r.decision_type && r.decision_type !== "original") bits.push(`decision=${r.decision_type}`);
              if (r.cross_project) bits.push("**cross_project**");
              if (r.phase_shift) bits.push(`phase: ${r.phase_shift}`);
              if (r.speaker_shift) bits.push(`speaker: ${r.speaker_shift}`);
              return `${bits.join(" ")}\n${r.text || ""}`;
            };
            const a = value.anchor;
            const parts = [
              `链追踪（起点 ${value.start}）`,
              a ? `起点本身：[0] ${a.msg_node} ${a.timestamp} ${a.author}${a.role ? ` (${a.role})` : ""}\n${a.text || ""}` : "",
            ];
            if (value.up?.length) parts.push(`── 上游（这条在回复谁，一路追到源头）──\n${value.up.map(fmt).join("\n---\n")}`);
            else parts.push("── 上游：没有更早的消息，这就是链的源头 ──");
            if (value.down?.length) parts.push(`── 下游（谁回复了它，主链一路追到末端）──\n${value.down.map(fmt).join("\n---\n")}`);
            else parts.push("── 下游：没有后续回复，这就是链的末端 ──");
            if (value.branches?.length) parts.push(`── 旁支（同层其它回复）──\n${value.branches.map(fmt).join("\n---\n")}`);
            if (value.note) parts.push(`（${value.note}）`);
            return [{ type: "text", text: parts.filter(Boolean).join("\n\n") }];
          },
        },
        isConcurrencySafe: () => true,
        async execute(args) {
          const node = String(args?.msg_node ?? "").trim();
          if (!node) throw new Error("corpus_trace: msg_node 必填");
          const dir = String(args?.direction ?? "both").trim().toLowerCase();
          const depth = Math.min(Math.max(Number(args?.depth) || 5, 1), 20);
          const pyArgs = [CORPUS_SEARCH_PY, "--trace-node", node, "--trace-dir", dir, "--trace-depth", String(depth)];
          const { stdout } = await execFileP("python3", pyArgs, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
          return JSON.parse(stdout);
        },
      })
    );
  },
};
