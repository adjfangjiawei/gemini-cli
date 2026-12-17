# Gemini-CLI 深度改造需求与架构设计总文档（全量逐轮核对版）

> **仓库分支**：`feat/autonomous-cleanroom-kv-agent`（基于 `git@github.com:adjfangjiawei/gemini-cli.git` 独立分支演进，保持官方 `main` 干净，严禁提交任何 API Key/密钥）
> **最后核对基准**：已逐行对照全部 74 轮历史对话（`F:\SoftwareDevelop\对话内容.md`，2,893 行）与最新指令，零遗漏覆盖。
> **定位**：面向中大型复杂软件工程的 **100% 通用化、零遗忘对话与规范、零短调用、高密压缩上下文、反 Demo 深思考、单次控量写码、5 阶段 Clean-Room 形式化验证、全程透明可观测** 自治 Coding Agent。

---

## 1. 不可逾越的核心底线（全部来自真实对话硬指令）

1. **100% 通用化 Agent（零业务、零具体实现教学、零行数硬编码）**
   - 系统提示词与工具 Schema **绝对不得出现具体业务领域名词**，也不得写“具体某个任务该怎么实现”或“单个文件必须写满 N 行”这类作弊规则。
   - 必须依靠 **通用工程流程机制**（细粒度拆分 + 写前逐文件详尽规划 + 对抗式反 Demo 自批判 + Clean-Room 审查）来遏制模型偷懒与 demo 化。
2. **绝对不能忘记对话内容与规范（零失忆铁律）**
   - 彻底废弃官方有损 LLM 摘要压缩（`utility_compressor`）。
   - **不仅 Turn-0 需求与规范永久 Pin 住，后续每一轮人类用户发出的所有对话指令、纠偏与硬约束（无论多短，哪怕只有 10 个字）都必须永久无损存档进 KV Store、镜像到 `.gemini/USER_DIRECTIVES.md`，并在超 100W Clean Epoch Reboot 时原字原样保留，绝不遗忘、绝不转述失真！**
3. **禁止盲人摸象与碎片化短调用（全输入 + 高密度有效长输出）**
   - 彻底摆脱“反复 `grep` -> 读几十行 -> 猜着改 -> 报错再 `grep`”的盲人摸象模式。
   - 追求 **50W+ 级大上下文高密输入 + 全程 `HIGH` 深度思考 + 高 KV 缓存命中 + 极少次数的高密度长调用**；短调用（隐蔽后台辅助调用、数百 token 试探轮、断流后额外补读轮）绝对不可接受。
4. **读尽量多、想尽量深、写严格控量（一次不要让它写太多代码）**
   - **读**：单轮并发全量拉取所需全部上下文（读文件上限 ≥20 万行）。
   - **想**：动手写代码前把所有东西彻底想透——每个文件写之前必须先走完整细化规划 + 对抗式反 Demo 自批判（支持多步续思考突破单次 600s 墙）。
   - **写**：**一次不要让它写太多代码**（每里程碑 / 每执行轮最多 1~2 个核心源码文件），避免单次硬塞十几个文件导致每个文件被压缩成 200~400 行玩具 demo 或撞上 600s 网关超时。
5. **高信息密度源码 + 严格自底向上一次性写好（严禁 Demo-First 与低密度水代码）**
   - 禁止先写简陋 demo / 临时简化构建文件再迭代重写；必须按模块依赖 DAG 严格自底向上逐层一次产出最终生产级代码与永久构建目标。
   - 产出的源码本身必须具备 **高信息密度**，杜绝大量低信息量模板代码、机械重复水代码与只处理 happy-path 的浅层实现。
6. **物理禁止作者自写测试 + 完整上下文自审 + 5 阶段 Clean-Room 形式化验证**
   - 作者完成编码后不得急急忙忙提交，必须先做完整上下文逐项对照 Review；严禁写无效敷衍测试。
   - 在工具层物理拦截执行任务的 Author AI 创建/修改任何测试文件（作者写测试必然全绿）。
   - 审查与形式化验证必须由 **剥离全部前序对话上下文的 Clean-Room AI** 独立完成并真机运行。
7. **无需人工管脚本 + 交互纠偏 + 关闭可 `/resume` + 全程透明可见**
   - 所有能力直接内置进 `gemini` 主命令，用户只提需求，Agent 自主调度全部阶段与压缩表示。
   - 支持类 Antigravity 的运行中交互输入（普通回车排队、快捷键立即插队纠偏不丢成果与记忆）与关闭后 `/resume`。
   - 压缩表示、每轮规划/自批判、实时阶段进度与 API 遥测全部以可读文件透明落盘，随时可查。

---

## 2. 逐项需求清单与当前实现映射

### 2.1 模型上限释放、全流程 `HIGH` 推理、突破 600s 与零短调用

| 需求项 | 详细要求（对应对话来源） | 当前实现位置 | 状态 |
|---|---|---|---|
| Gemini 4 满血支持与网关兼容 | 原生支持 `gemini-4-carbon` / `hydrogen` / `neon`、`maxOutputTokens = 1,048,576`、兼容标准 v1beta 网关与本地 `~/.gemini/.env` | `packages/core/src/config/models.ts`, `defaultModelConfigs.ts`, `tokenLimits.ts`, `geminiChat.ts`, `packages/cli/src/config/auth.ts` | 已落地 |
| 全流程锁死 `HIGH` 且绝不丢失推理等级 | 彻底根治 `Medium`/`LOW` 静默降级或网关日志显示 `-`（未传推理等级）；所有主调用、执行轮、续写轮、IR 编译轮、Clean-Room 阶段均强制透传 `thinkingLevel: HIGH` | `packages/core/src/core/geminiChat.ts`, `packages/cli/src/nonInteractiveCli.ts`, `autonomousOrchestrator.ts` | 已落地 |
| 彻底清零隐蔽后台短调用 | 关停默认 LLM 循环检测、后台会话摘要、Fast-Ack 与碎片化子代理委派；清除官方 System Prompt 中诱发短回复/盲目 grep/分多轮微改的矛盾指令 | `loopDetectionService.ts`, `sessionSummaryUtils.ts`, `fastAckHelper.ts`, `prompts/snippets.ts` | 已落地 |
| 解除读写、命令与轮次截断上限 | 单次读文件 ≥ 20 万行（现 **250,000 行 / 100MB**）；Shell/工具输出 **2MB–4MB**；`MAX_TURNS = 1000`；放开不同路径并发写入调度 | `tools/read-file.ts`, `tools/shell.ts`, `tools/batch-ops.ts`, `utils/constants.ts`, `config/config.ts`, `scheduler/scheduler.ts` | 已落地 |
| 批量并发原语与突破 600s 机制 | `batch_ops` 单轮合并并行读与串行/并行命令链；写文件改走纯文本流式围栏 `<<<WRITE_FILE>>>` 实时逐文件落盘（已实测纯文本 SSE 突破 600s 达 1187.9s，彻底规避大 JSON `functionCall` 缓冲在 ~600s 撞墙）；配合多步续思考与锚点续写 | `tools/batch-ops.ts`, `utils/streamingFileMaterializer.ts`, `nonInteractiveCli.ts`, `autonomousOrchestrator.ts` | 已落地 |
| 断流零短调用恢复 | 中途遇偶发 502 / 断流时保留已落盘文件，并把已落盘文件内容直接内联进恢复消息，杜绝额外补读短调用 | `packages/cli/src/nonInteractiveCli.ts`, `packages/core/src/core/geminiChat.ts` | 已落地 |
| 全量线级抓包落盘监控 | 每次 API 调用完整无截断保存 `request.json`、`system-prompt.txt`、`response.json` 与 `pipeline_trace.jsonl`，1:1 对齐中转站账单与输入/缓存/输出长度 | `packages/core/src/core/loggingContentGenerator.ts` | 已落地 |

---

### 2.2 上帝视角与 AI 专用极限高密无损压缩表示（L0 / L1 / L2）

| 维度 | 详细要求（对应对话来源） | 实现与落盘位置 | 状态 |
|---|---|---|---|
| **L0 全局骨架地图** | 毫秒级提取目录树、类/结构体/函数签名与依赖拓扑，直接干掉 80%+ 盲目 `grep` | `packages/core/src/tools/repo-map.ts`（`repo_map`） | 已落地 |
| **L1 极限高密无损压缩表示** | 几百万行代码分析靠逻辑形式化而非原始语法；**给 AI 消费不必照顾人类排版，允许高度缩写、紧凑中文+原样标识符+数学/逻辑算符、声明式规则表（编程语言不支持的表达）**；彻底剥离版权头、注释、换行空格、`\|\|` 链、胶水套壳、重复循环与大常量查找表，**100% 无损保留所有分支条件、边界阈值、宏守卫、错误码、状态写入与 `@L起-L止` 回溯锚点**（目标 ~6x–15x 压缩，如 1000 行压成 ~2000 字级） | Stage-A 确定性引擎：`packages/core/src/tools/code-logic-ir.ts`（`code_logic_ir`）<br>Stage-B 批量长调用语义编译：`autonomousOrchestrator.ts:syncDenseLogicCache` + `scripts/compile-dense-nl.mjs`<br>SHA256 永久缓存：`.gemini/dense-nl-cache/<sha256>.md` | 已落地 |
| **L2 按需原文回溯** | 全局分析、根因定位、审查完全基于 L1 压缩表示；仅在真正修改或精确核验时，按 `@L起-L止` 锚点通过 `read_context_bundle` / `batch_ops` 批量拉取 L2 原文 | `packages/core/src/tools/read-context-bundle.ts`（`read_context_bundle`） | 已落地 |
| **压缩表示全程透明镜像** | 不再隐藏在哈希文件名下：自动 1:1 按源码路径镜像每个文件的压缩表示与压缩倍率，并提供全仓汇总单文件随时查阅 | `.gemini/compressed-ir/<relPath>.ir.md`<br>`.gemini/compressed-ir/ALL_COMPRESSED_REPO.md`<br>`.gemini/pipeline/<runId>/LIVE_COMPRESSED_REPO.md` | 已落地 |
| 配套内置通用 Skill | 函数/类列表与骨架捕获 Skill（`repo-skeleton-capture`）+ 代码转 AI 极限高密无损逻辑 Skill（`code-to-dense-logic`），内置随 `gemini-cli` 分发，零业务绑定 | `packages/core/src/skills/builtin/repo-skeleton-capture/SKILL.md`<br>`packages/core/src/skills/builtin/code-to-dense-logic/SKILL.md` | 已内置落地 |
| `read_context_bundle` 依赖图自动展开与 `grep` 严格降级 | `read_context_bundle` 支持入口文件、通配符及 1–2 层 `#include`/`import` 依赖自动展开一次性连根拉全；严禁局部切片盲写（Read-All-First）；`grep` 仅限精确报错串或全局宏定位，禁止用 `grep` 探索模块结构 | `packages/core/src/tools/read-context-bundle.ts`, `packages/core/src/prompts/snippets.ts` | 已落地 |

---

### 2.3 KV 驱动的零失忆 >100W 虚拟内存引擎与缓存保护

| 需求项 | 详细要求（对应对话来源） | 当前实现位置 | 状态 |
|---|---|---|---|
| **零遗忘全部用户对话与规范（最高优先级）** | **永久保留 Turn-0 需求/规范 + 每一轮人类用户对话与纠偏指令（0 字符长度门槛，哪怕 5 个字也永久存档）**；自动同步人类可读账本 `.gemini/USER_DIRECTIVES.md`；即使触发 >100W Pass 5 Clean Epoch Reboot 也全文原样带入新 Epoch，绝不失忆 | `packages/core/src/context/contextKvStore.ts`, `packages/core/src/context/deterministicMemoryEngine.ts` | 已修复落地 |
| 彻底废弃官方有损 LLM 摘要压缩 | 0 次总结类 LLM 调用；不再把历史喂给模型写散文摘要导致规范与代码细节指数衰减 | `packages/core/src/context/chatCompressionService.ts`, `packages/cli/src/config/settingsSchema.ts` | 已落地 |
| 保护隐式 KV Prefix Cache（≥1h TTL） | 实测上游缓存保质期 ≥ 1 小时；85% 水位以下严禁改写历史前缀，Stage-2 跨里程碑复用同一连续会话，最大化 70%–99% `cachedContentTokenCount` 命中率 | `packages/core/src/context/toolOutputMaskingService.ts`, `autonomousOrchestrator.ts` | 已落地 |
| 默认对话全过程 KV 落盘索引 | 每轮自动以确定性 KV 对（`spec:*` / `user:*` / `file:*` / `write:*` / `cmd:*` / `plan:*` / `note:*` / `epoch:*`）无损持久化至 `.gemini/context-kv/`（内容寻址去重） | `packages/core/src/context/contextKvStore.ts` | 已落地 |
| 超 100W 5 级确定性无损回收 | Pass 1 折叠旧命令日志 → Pass 2 去重过期文件副本 → Pass 3 L2 原文降级 L1 压缩逻辑 → Pass 4 冷块换出为精确 KV 指针 → Pass 5 零 LLM Clean Epoch Reboot（保留全部用户对话账本 + Turn-0 + 权威文件/Git 清单 + Pinned Notes + KV 目录 + 模型原版最新蓝图） | `packages/core/src/context/deterministicMemoryEngine.ts`, `packages/core/src/core/client.ts` | 已落地 |
| O(1) 批量无损取回 | 通过原生 `kv_memory` 工具单次批量取回任意被换出键的原文（`raw`）或压缩逻辑（`ir`） | `packages/core/src/tools/kv-memory.ts`（`kv_memory`） | 已落地 |

#### 上下文“持有 vs. 丢弃/降级”双边决策矩阵（持续调优准则）

| 决策类别 | 具体内容 | 处理策略 |
|---|---|---|
| **永久持有（MUST HOLD，绝不丢失）** | Turn-0 需求与规范、**全部轮次人类用户对话与纠偏指令（0 字符门槛）**、核心不变量 `note:*`、当前权威文件终态/高密逻辑 IR、模型原版最新蓝图、未解决报错与失败上下文 | 永久 Pin 在工作内存或无损写入 `.gemini/USER_DIRECTIVES.md` + Pass 5 Clean Epoch Checkpoint |
| **降级持有（DEMOTE，去噪保逻辑）** | 较早轮次读入且当前不再直接编辑的大段 L2 原始源码 | 降级为 L1 极限高密无损逻辑 IR（6x–15x 压缩，附带 `kv_raw` 指针，不丢逻辑、清除语法噪音） |
| **无损换出/丢弃噪音（DISCARD NOISE）** | 已解决的旧编译/命令冗长进度日志、被后续改写覆盖的过期旧版本文件副本、ANSI/重复进度行、写入正文双倍回显 | 折叠为 1 行确定性 KV 指针（`[KV_CMD: ...]` / `[KV_SUPERSEDED: ...]`），RAM 零污染且磁盘 100% 可回溯 |

---

### 2.4 动手前彻底想透 + 控量写码 + 遏制 Demo 偷懒

| 需求项 | 详细要求（对应对话来源） | 当前实现位置 | 状态 |
|---|---|---|---|
| 严格自底向上一次写好 | 禁止先写简单构建文件或临时入口凑 demo 再迭代重写；逐层产出永久模块与独立构建目标，最终入口只在最后装配 | `autonomousOrchestrator.ts`, `prompts/snippets.ts` | 已落地 |
| 单组件细粒度拆分（1~2 核心文件/里程碑） | **一次不要让它写太多代码**：每里程碑仅负责 1 个高内聚组件（最多 1~2 个核心源码文件），列明完整生产能力清单 `C1..Cm` 与边界清单 `E1..Ek`；大型系统拆为 35–80+ 个聚焦组件 | `packages/cli/src/autonomousOrchestrator.ts` | 已落地 |
| 写代码前强制 2 阶段逐文件规划与反 Demo 自批判 | 默认 `GEMINI_DEEP_THINK_PHASES=2`：<br>• **Phase 1**：逐文件详尽规划所有内部数据结构、状态机、热冷路径、生命周期/回收、并发隔离、可观测性与失效边界；<br>• **Phase 2**：对抗式反 Demo 自批判与扩容（假设 Phase-1 因“仍偏 demo”被打回，补全所有遗漏机制再锁定）；<br>• **Phase 3**：按锁定蓝图零压缩落盘，**每轮最多流式输出 1~2 个核心文件**，不压缩、不撞超时 | `packages/cli/src/nonInteractiveCli.ts`, `autonomousOrchestrator.ts`, `prompts/snippets.ts` | 已落地 |
| 源码高信息密度与防模板水代码 | 消除低信息量模板水代码、冗长复制粘贴分发表与空壳封装，确保实现主体为高密度真实算法、状态机与边界逻辑 | `prompts/snippets.ts`, `autonomousOrchestrator.ts` | 已落地 |
| 确定性里程碑验收门禁 | 校验里程碑声明的全部源码文件与真实构建产物存在，缺失自动触发最多 2 轮修复 | `packages/cli/src/autonomousOrchestrator.ts` | 已落地 |

---

### 2.5 5 阶段 Clean-Room 形式化开发、审查与验证闭环

| 阶段 | 隔离边界与职责 | 输入 | 输出 | 状态 |
|---|---|---|---|---|
| **Stage 0** | 自动高密 IR 同步 | 现有工作区源码 | BEFORE 压缩快照 + `.gemini/compressed-ir/` | 已落地 |
| **Stage 1** | Spec AI（**零代码**） | 纯用户需求 + 本地环境事实 | 外部形式化工具需校验的完整规约、不变量 `I1..Ik`、禁用反模式 `P1..Pm`、验证需求 `V1..Vq`/`N1..Nr`、严格自底向上单组件里程碑 | 已落地 |
| **Stage 2** | Author AI（**物理禁写测试** `GEMINI_AUTHOR_NO_TESTS=1`） | 需求 + Stage-1 规约（连续 KV 会话）；交付前先完整上下文自审，禁止急忙提交与凑数测试 | 最终生产级代码 + 真实目标编译通过 + 每里程碑刷新压缩 IR 镜像（累计 ≥35KB 自动批量 LLM 编译） | 已落地 |
| **Stage 3** | Clean-Room Principal Reviewer（**剥离全部前序对话**） | 完整需求 + Stage-1 规约 + 修改前/后压缩表示 | **Gate #1 优先判定反 Demo 架构深度与完整度**（先判是不是 demo，再查 Gate #2 局部 bug 与边界）；`FAIL` 自动打回 Author 修复 | 已落地 |
| **Stage 4** | Clean-Room Verifier-Spec AI（**剥离全部前序对话**） | 需求 + Stage-1 规约 + 修改后压缩表示 + 本地环境探测 | 形式化验证的压缩语言（正向证明 + 反向反例/变异证明） | 已落地 |
| **Stage 5** | Clean-Room Verifier-Codegen & Runner（**剥离全部前序对话**） | Stage-4 压缩验证语言 + 本地环境探测 | 1:1 落盘可执行形式化验证代码（含 `MAX_TOKENS` 自动无损续写）+ 真机运行验证（失败仅允许 Author 修复生产代码） | 已落地 |

---

### 2.6 无缝易用性、交互纠偏、断点续跑与全程透明化

| 需求项 | 详细要求与路径 | 状态 |
|---|---|---|
| 原生内置零外挂脚本 | 直接 `gemini -y --skip-trust` / `--prompt-file` / `--autonomous` / `--simple` 启动，无需用户手动调用外挂脚本；配好 `~/.gemini/.env` 与 `gemini.ps1`（突破 Windows `cmd.exe` 8191 字符限制） | 已落地 |
| 类 Antigravity 运行中交互纠偏 | 运行中按 `Enter` 推入排队队列；跑偏时按快捷键（当前默认 `Alt+M`，可在键位配置修改，不强绑）立即中止当前推理并带着纠偏意见重跑当前阶段，不丢已写成果与记忆 | 已落地 |
| 关闭随时 `/resume` 续跑 | 断点实时保存在 `.gemini/pipeline/latest-state.json`；重新进入后 `/resume pipeline` 或 `gemini -y --skip-trust --resume-pipeline` 精确续跑 | 已落地 |
| 全程透明可观测产物 | • `.gemini/LIVE_STATUS.md`：实时阶段、里程碑总表、压缩率与 API 遥测表<br>• `.gemini/USER_DIRECTIVES.md`：零遗忘用户全部对话指令账本<br>• `.gemini/compressed-ir/<relPath>.ir.md` & `ALL_COMPRESSED_REPO.md`：压缩表示逐文件与全仓镜像<br>• `.gemini/pipeline/<runId>/readable/`：每轮 Phase-1 规划、Phase-2 反 Demo 自批判与执行的可读 Markdown<br>• `.gemini/pipeline/<runId>/api-dumps/` & `pipeline_trace.jsonl`：原始线级请求/响应与指标日志 | 已落地 |

---

## 3. 端到端真实项目验收与反 Demo 审计铁律（仅用于外部验收，严禁写进 Agent 系统提示词）

1. **真实靶场项目**：`F:\SoftwareDevelop\aetherdb`（需求文档 `F:\SoftwareDevelop\aetherdb\REQUIREMENTS.md`，目标 ~10W–20W 行级零 GUI 纯 C++20 嵌入式+分布式数据库与共识引擎）。
2. **绝对职责隔离**：协调者 **0 参与代写 AetherDB 源码**，每 15 分钟持续自动巡检日志、遥测与产出代码，发现 `gemini-cli` 缺陷立即反哺调优。
3. **真实工业标杆对照规范（禁止偷懒与虚报）**：
   - 必须完整克隆（禁止稀疏检出敷衍）真实上游工业标杆仓库（LLVM / RocksDB / PostgreSQL / DuckDB / LZ4 / etcd-raft），执行完整 `tree` 并将核心参照文件合并通读后再建立外部验收标准；严禁引用不存在的文件路径。
4. **反 Demo 第一视角审计（体量与架构完整度优先于局部找虫）**：
   - 审查生成代码时，**先判是不是 demo 级实现**（对照工业标杆检查组件架构体量、能力完整度、生命周期/回收/并发/恢复机制；明显过短或过度简化的玩具实现直接一票否决，绝不拿 400 行 demo 扣局部细节后判合格）；
   - 再查具体逻辑错误、未定义行为、并发竞态与边界漏洞；
   - 同步核验 API 遥测与 **5 项硬性量化指标**：
     1. 总 API 往返轮数（消除挤牙膏）；
     2. 单轮并发工具调用/信息吞吐密度（只读并发 `Promise.all` + 批量命令流水线，解除单轮工具数截断）；
     3. Token 经济性与缓存命中率（`cachedContentTokenCount` 高命中，拒绝重复冷启动）；
     4. 生成完整性与推理等级（100% `thinkingLevel=HIGH`、零 `Medium`/`-`、零 `MAX_TOKENS` 静默截断、零 `TODO`/省略号）；
     5. 工程交付质量（Pass@1 编译通过率 + 独立 Clean-Room Stage 3 `PASS` & Stage 5 形式化验证 `VERIFIED_PASS`）。
