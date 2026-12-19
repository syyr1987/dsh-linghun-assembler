# dsh-linghun-assembler

灵魂的记忆提取侧·**认知循环精简版（v0.4.2+）**：每次用户消息触发「判断 → 捞取 → 筛选 → 组装 → 被判定 → 校准」六步闭环，由**机制层（判官启发式/捞手 BM25/筛选员启发式/书记）+ 一个分身子智能体（筛选员 LLM 判断/编辑组装）**承载；按当前问题 BM25 检索 + 筛选分级 + LLM 组装「有用素材包」，经 linghun 注入通道注入——**记忆按需供给，不再全文倾倒**。

> 组合形态：`dsh-linghun`（注入通道 + 记忆布局） + `dsh-linghun-assembler`（认知循环 + 提取 + 组装）。linghun 保持零 LLM 调用、零改动面；本插件独立版本迭代、独立启停。

> **v0.4.2 整合语料二次检索（2026-10-26）**：并入原独立插件 `dsh-corpus-search` 的 `corpus_search` 工具（`corpus.js`，原插件已退役），协议升级为 **R-E25 捞手分级候选包版**——捞手只把候选捞出来并标注证据等级（DIRECT/WEAK/MENTION），不做「够不够答」判定、不拒答；证据充分性与拒答决策由收口者根据分级证据自行判断。由此 assembler 成为「捞手」单一入口：**记忆侧 BM25 检索组装 + 语料侧二次检索**都在这里。依赖公共海马体 `dsh-hippocampus`（三方共享单例，warm.js 通过 `../dsh-hippocampus/index.js` 导入，package.json 以 `file:` 依赖声明，打包后由 pnpm store 解析）。

> **v0.4.2 角色精简（2026-10-26，主人定）**：筛选员（Screener，git 历史 19df744 捡回）按「主智能体分身子智能体」定位接入——共用记忆和工作区、只做输入侧判断，prompt 注入与史官/编辑同款认知架构段。**史官/辩手角色退役**（职责并入筛选员判断 + 编辑组装纪律：timeline 分类纪律新增、矛盾标注由编辑纪律第 3 条承担）。判官保留代码启发式（路由机制，零 LLM）、书记保留（状态机制）。同时修复历史 bug：编辑分类纪律原只走 `guessCategory` 三种，`event_ordering/preference_following/contradiction_resolution/temporal_reasoning/timeline` 纪律从未生效，现改为传 `judge.strategy`。

> **v0.4.5 语义锚点判定（2026-10-28，v053 迁移落地）**：组装前先对候选池做**单源锚点判定**——LLM 从 top-K 候选里判定「最近消息最直接相关的唯一记忆锚点」，命中后只保留锚点 + 至多 2 条补充 ID，**限长收敛到 1600 字符**再交编辑组装；候选弱信号或 LLM 判定不可用时降级取候选 top-1（`anchorFallback`）。组装素材包顶部标注 `【组装者语义锚点】`（判定锚点 + 理由），收口者按硬锚纪律（linghun-plugin v0.4.8 的 `ANCHOR_DISCIPLINE`）锚定该条、忽略其余候选——**先判单源锚点、再限长、再硬锚**，对应 v053 满分实验（全部 conversation session 判定空间 + 加权 top-3，401/401）。配置：`team.anchor.enabled`（默认开）、`team.anchor.llm`（默认 false = 代码降级 top-1；true 才走 LLM 语义判定）、`team.anchor.topK`（默认 8）。

## 认知循环（精简后）

「提取侧子智能体」内部是**机制层 + 一个分身子智能体**：判断和组装交给分身子智能体（LLM），路由和状态归代码机制（零 LLM 成本）。

```
用户消息 → turn/start
  → 反馈采集（上一轮素材包是否被本轮问题命中 → 校准信号）
  → 判官（Judge，代码启发式）：问题分级 light/medium/deep，决定捞取策略
  → 捞取（Act）：BM25 + 题型分流（代码）
  → 筛选员（Screener，分身子智能体）：相关/事实/推测/置信度分级，默认代码启发式、LLM 可选，置信度闸门 floor=0.6 兜底
  → 组装（Compose）：编辑压缩成「有用素材包」（唯一必调 LLM，按 judge.strategy 分类纪律）
  → 被判定（Feedback）：下轮 query 与素材包关键词重叠度判定命中
  → 校准（Calibrate）：书记回写循环状态 cycle.json + 缺口 gaps.md
```

### 角色分工

| 角色 | 职责 | 预算纪律 |
|---|---|---|
| **判官 Judge** | 问题分级（light/medium/deep）+ 策略选择 | 代码启发式（零 LLM）；`judge.llm=true` 才调 LLM |
| **捞手 Retriever** | BM25 检索 + 题型分流 | light 直通 / medium BM25 / deep BM25 |
| **筛选员 Screener** | 相关/事实/推测/置信度分级（分身子智能体判断层） | 默认代码启发式（零 LLM）；`screener.llm=true` 升级 LLM；置信度闸门 floor=0.6 |
| **编辑 Editor** | 压缩成有用素材包（带循环上下文，按 judge.strategy 分类纪律） | 每轮必调（复用 assemble.js 分类 prompt + 新增 timeline 纪律） |
| **书记 Scribe** | 循环状态落盘 + 缺口回写 | 纯代码零 LLM |
| ~~史官/辩手~~ | ~~deep 时序组织 / 矛盾扫描~~ | **已退役**（职责并入筛选员 + 编辑纪律；函数保留防外部引用） |

### 领域模型（子智能体有领域，主智能体共享）

每个子智能体管理一块领域，全部长在海马体 memory/ 内——领域有主权，但不搞信息孤岛：

```
$DSH_HOME/linghun/memory/team/     # 团队工作区（与 warm/cold/episodic/journal/assembled 并列）
├── cycle.json                     # 共享认知台账（书记）：回合/判定统计/反馈
├── gaps.md                        # 共享缺口登记（书记）：检索未命中
├── judge/                         # 判官领域
├── archivist/timelines/           # 史官领域：时序梳理缓存（同 topic 复用免重梳）
├── advocate/                      # 辩手领域
└── editor/                        # 编辑领域
```

- **史官缓存复用**：deep 梳理过的 topic 落 `archivist/timelines/index.json`（带日期）；同主题且 7 天内新鲜直接复用，标注「史官·缓存复用」，不重复烧 LLM。
- **判官履历**：每次判定决策落 `judge/history.jsonl`（回合/分级/策略/依据，最多 200 条），可复盘「分级-反馈」对应关系。
- **编辑发布记录**：每次素材包交付落 `editor/bundles.jsonl`（条目数/来源标记/字符量），可追溯每轮注入了什么。
- **主智能体共享**：linghun 的 memory_read 输出「团队认知台账」段——回合数、判官分级、反馈命中/未命中、缺口清单、史官已梳理 topic、判官最近分级、编辑最近交付。主智能体看海马体时能看到自己的认知循环状态，据此补记忆（缺口 → memory_append → 下轮命中）。
- **缺口闭环**：gaps.md 暴露给主智能体后，检索未命中的 query 可被人工/主智能体补进 warm，形成「缺口驱动补记忆」闭环。

### 循环状态（团队工作区）

`$DSH_HOME/linghun/memory/team/` 下由书记维护：

- **cycle.json**：回合数、判官分级统计、反馈命中/未命中、缺口列表（原子写，损坏自动回落空状态）
- **gaps.md**：检索未命中的用户 query 回写，供下次/人工补记忆

ready 启动时会打印团队工作区路径。

## 为什么需要组装层

warm 记忆原文注入有两个已知缺陷（BEAM/100K 交叉验证实证）：

1. **长度失控**：warm 条目多、长，全文注入挤占 prompt；BM25 检索又因长文档惩罚漏掉最新关键事实。
2. **与问题脱节**：原文注入不按当前问题聚焦，相关细节淹没在无关条目里。

组装层把「检索 → 组装」机制化：每次用户消息开始时按 query 检索命中条目，LLM 压缩成「有用素材包」再注入，回答者拿到的是**相关、紧凑、细节原样**的素材。

### 子智能体定位与查证边界（v0.3.0）

- **收口者架构**：子智能体（编辑/史官等）是主智能体的记忆提取侧，运行在主智能体认知架构内；负责输入侧素材供给，不替主智能体做最终判断与回答。
- **HHH 输入输出解耦**：主智能体输出侧 HHH=诚实>友善>有用（管「怎么说真话」）；子智能体输入侧=素材给足（诚实约束的是「不编造事实」，不约束展开度）。
- **候选未命中标注（第6条）**：候选条目中无直接相关数据时，如实标注「候选条目中未检索到该数据」，不编造；但这是**输入侧检索事实，不是记忆库的最终裁决**——主智能体是收口者，由它决定是否进一步查证（配合 dsh-linghun v0.3.0 的未命中查证纪律）。
- **自定义工作区/领域库接入（v0.3.2）**：配置 `retrieval.workspaceDirs` 后，递归扫描这些目录下的 `.md` 文件作为 warm 之外的额外候选源，参与 BM25 检索与「候选未命中」判定；命中块带 `【工作区·文件名】` 来源标记。领域本体知识不再游离于记忆闭环之外。

## 工作机制

```
用户消息 → turn/start
  → collectLastUserQuery（跳过运行时上下文注入）
  → 反馈采集：上轮素材包与 query 关键词重叠度 ≥0.25 且命中显著词 → 命中（校准信号）
  → 判官：问题分级（代码启发式或 LLM）→ 捞取策略
  → 捞取：light 直通 / medium BM25+题型分流 / deep BM25+题型分流+时序素材（史官）
  → 组装：编辑角色带循环上下文压缩「有用素材包」
  → 书记：recordTurn + 无命中缺口回写 gaps.md + 写 cycle.json
  → 写素材包 → linghun memory.assembler.injectPath 注入
```

- **判官分级**：`deep`（来龙去脉/矛盾/历史/演变/对比等）走最强捞取 + 时序；`medium`（总结/状态更新）走 BM25 广覆盖或时间保底；`light`（常规）直通。默认代码启发式零 LLM，`judge.llm=true` 才调 LLM（失败自动降级启发式）。
- **题型分流（STRATEGY）**：`knowledge_update` 加时间保底（BM25 top-12 + 最近 6 条强制并入，防长文档惩罚漏最新数值）；`summarization` 广覆盖（top-24，泛化 query 命中分散）；其他纯 BM25（top-12）；deep 追加 `max(18, topK)` 并强制史官时序素材。
- **摘要双轨 prompt**：`summarization` 类强制保留「事实线 + 建议线」（实际做过的功能/决策 + 模块化/验证/配置建议），防组装 LLM 压缩时裁掉建议要点。
- **LLM 通道**：`ctx.inject(["llm"])` 复用会话 llmClient，provider/model 从 `request/header` 事件取（与 linghun 收尾评估同一模式）；角色 LLM 调用统一 `callRoleLlm`（结构化输出 + JSON 提取）。
- **降级**：LLM/检索失败默认保留上次素材包，不覆盖、不阻断对话；史官/辩手失败直接跳过。
- **防抖**：同会话 5s 内不重复组装。

## 安装与配置

**必须用 DSH 插件方式安装**（声明了 `dsh.bundle`，`dsh plugin add` 才会挂载为 profile layer；裸 `npm i` 只装依赖不挂载）：

```bash
# 以 web profile 为例（其他 profile 同理）
dsh plugin --profile web add dsh-linghun-assembler
```

**零配置联动**：默认素材包路径为 `$DSH_HOME/linghun/memory/assembled.md`，与 `dsh-linghun` 的 `memory.assembler.injectPath` 默认约定值同值——装完即可工作，无需配置。

需要自定义路径时（两侧必须填**同一个**路径）：

```yaml
# linghun 配置
memory:
  assembler:
    injectPath: /path/to/assembled.md   # 素材包写入/读取路径
```

```yaml
# linghun-assembler 配置
enabled: true
warm:
  path: ""            # 默认 $DSH_HOME/linghun/memory/warm.md
output:
  injectPath: /path/to/assembled.md    # 与 linghun memory.assembler.injectPath 同值
  label: 以下记忆素材由认知循环团队按当前问题从记忆库组装（仅保留相关条目，细节原样）
retrieval:
  mode: auto          # auto=按体量自适应；always=强制 BM25；never=强制直通
  autoThreshold: 24   # auto 模式下 warm 条目数 ≤ 此值走直通（全量交 LLM，免检索层）
  maxDirectChars: 8000  # 直通时素材文本上限，超出截断并标注
  topK: 12
  strategy: true
  workspaceDirs: []   # 自定义工作区/领域库目录（v0.3.2）：递归扫描其中 .md 作为 warm 之外的额外候选源
assemble:
  temperature: 0.2
  maxTokens: 1200
debounceMs: 5000
fallbackKeepLast: true
team:
  cycleDir: ""        # 默认 $DSH_HOME/linghun/memory/team（cycle.json + gaps.md）
  judge:
    llm: false        # 判官默认代码启发式，零 LLM；true 才走 LLM 分级
  archivist:
    enabled: true
    topRecent: 8      # warm 最近访问 top N
    episodicTail: 6000   # 最近归档尾部字节
    journalDays: 3       # journal 最近 N 天
    journalTail: 4000    # 每天流水尾部字节
  advocate:
    enabled: false    # 辩手默认关
  feedback:
    enabled: true     # 反馈采集（下轮 query 与素材包重叠度判定命中）
  confidence:         # 把握探针（外挂元认知，v0.7.0）
    enabled: false    # 默认关；开了才在「判不出断言」时多一次探针调用
    baseURL: ""       # 直连端点（含 /v1），如 https://api.deepseek.com/v1
    apiKey: ""        # 直连凭证；三项任一为空则整段跳过，行为与 v0.6.x 一致
    model: ""         # 探针模型名，如 deepseek-chat
    threshold: 0.9    # P(有) 达到此值视为「材料里疑似有」；两轮 none 后据此判报疑
    expandTopK: 36    # 扩检索的 top-k
    maxRetry: 1       # 最多重判几轮
```

### 把握探针（v0.7.0，外挂元认知）

**解决什么**：集合判定出 `none`（一条断言都没判出来）时，这件事有两种含义，而模型自己分不开——

- 「我确定材料里没有」→ 该拒
- 「我没读出来」→ 该再查

模型自报把握做不到这个区分（实测：判对置信度 0.983、判错 0.978，是常数，不随对错变）。所以改成外部读 logprob。

**为什么必须直连**：DSH 宿主的 llm 服务不暴露 logprobs（`GenerateOptions` / `StreamChunk` 均无该字段）。采样替代也不成立——n=3 全一致时真实把握的 95% 下界只有 0.438，n=20 才 0.839，要判 0.90 阈值得采 50 次，成本两个数量级。所以探针自带 `baseURL`/`apiKey` 自己发请求，只在这一处绕开宿主（代价：不计入 cost-meter、不跟宿主模型切换走）。

**行为**：两件事分开，不绑在一起。

- **检索侧**：`judgedMode === "none"` 时按 `expandTopK` 扩一轮重判——这是检索策略，**不看 P**。搜多深、要不要再搜，是检索自己的设置，跟 logprob 无关。
- **判定侧**：扩完仍是 `none`（或 `maxRetry=0` 不扩）时，探一次 P：
  - P 低于 `threshold` → 高把握说「没有」→ **保持 `none`（拒答）**
  - P 达到 `threshold` → 材料里疑似有、但判不出断言 → **`unsure`（报疑）**

`answer` / `partial` 不探 P——判出断言就是读到了东西，不需要问把握。实测 answer 档 P 从 0.26 到 0.9997 都有，跟对错无关。

按 R-C28：报疑 > 否决 > 判错。`unsure` 是把「我没读出来」和「确定没有」分开的最后一道保险——它不硬答，也不假装知道。

**为什么 P 不在更早的地方参与**：`P(有)=0.000` 有两种含义（确定没有 / 没读出来），logprob 分不开。所以「要不要再搜」不看 P；P 只在最终判定是 `none` 时说话，决定「这个没有可不可信」。

**探针不给 system。** 早期版本加了句「只是提到同一个话题、同一个词但说的是另一件事，算没有」，结果把可答题的 P 全压到 1e-6（AUC 0.875，可答只有 3/42 判为「有」）。删掉后 AUC 0.936、可答 27/49。拒答组两种写法都是 21/21 判「没有」——该刹车的一次没漏，差别全在可答组认不认得出「有」。

**实证**：

单看探针本身（Finance 70 道，6 个 prompt 变体）：

| 变体 | 可答 P 中位 | 拒答 P 中位 | AUC |
|---|---|---|---|
| 带 system 严格约束 | 0.0000 | 0.0000 | 0.875 |
| 不带 system（当前实现） | 0.9385 | 0.0000 | **0.936** |

接进完整链路（28 道难样本：7 道以前判错的 + 21 道拒答对照）：

```
以前判错的 7 道 → 修好 6 道（第 7 道是 gold 问题，模型其实是对的）
拒答对照 21 道 → 20 道正确，零误答新增
```

早前 Python 实验（49 道干净样本、同一 prompt 内相对比较）：高把握 39 道 100%，低把握 10 道 50%→90%，合计 89.8%→98.0%。

> **双重挂载提醒**：若此前用 `cordis.patch.yml` 手工 `insert` 过本插件（旧方式），升级到声明 `dsh.bundle` 的版本后请**删除手工 insert 条目**，否则会挂载两次（每轮组装跑两遍）。


## 评测依据

BEAM/100K 交叉验证（100K_1 + 100K_2 两集，各 20 题）：

| 版本 | 检索策略 | 100K_1 严格/加权 | 100K_2 严格/加权 |
|---|---|---|---|
| v1 基线 | 纯 BM25 top-12 | 65 / 75 | — |
| v2 时间保底 | 无差别并入最近 6 条 | 55 / 70 | — |
| v3 题型分流 | knowledge 保底 / summary 广覆盖 | 50 / 67.5 | 50 / 60 |
| **v4 摘要双轨** | 分流 + 双轨 prompt | — | **70 / 77.5** |

跨集稳定信号：`instruction_following` 好（2/2）、`summarization` 差（0/2 → 双轨修复后 1/2，题 18 满分）。单轮 20 题噪声 ±10%，同集反复调参在拟合噪声——跨集一致的好坏才是真能力。

## 开发

```bash
npm test          # 16 项：warm 解析 / BM25 / 题型分流 / 双轨 prompt / 插件入口 / 自适应直通 / 联动实测
```

## 路线

- v0.1.x：运行时组装（当前，插件组合形态）
- v0.2.x：组装策略在线调参、素材包质量自评
- v0.3.0：`memory_search` 工具形态——插件内置运行时检索，免组装、免注入通道

评测链路（离线 assemble.py + BEAM/100K）见 `linghun-assembler/`，与本插件解耦、永久保留。

## License

AGPL-3.0
