# Gemini-CLI 深度改造需求与架构设计总文档

> **仓库分支**：`feat/autonomous-cleanroom-kv-agent`（基于官方 `gemini-cli` fork 独立演进，保持 `main` 干净，严禁提交任何 API Key/密钥）
> **最后更新**：2026-12-17
> **定位**：面向中大型复杂软件工程的 **100% 通用化、零短调用、高密压缩上下文、KV 零失忆、反 Demo 深思考、5 阶段 Clean-Room 形式化验证** 自治 Coding Agent。

---

## 1. 核心目标与不可逾越的底线

1. **100% 通用化 Agent（零业务/语言/行数硬编码）**
   - `gemini-cli` 的系统提示词、编排器提示词、工具 Schema 必须完全领域无关、语言无关。
   - **严禁**在系统提示词中写死具体业务名词、具体实现技巧或“每个文件必须写满 N 行”这类伪指标；必须通过 **架构流程机制**（细粒度拆分 + 写前逐文件规划 + 对抗式反 Demo 自批判 + Clean-Room 审查）根治模型偷懒与 demo 化实现。
2. **禁止盲人摸象与碎片化短调用**
   - 严禁像传统 Agent 一样反复 `grep -> 读几十行 -> 猜着改 -> 报错再 grep`。
   - 追求 **大上下文全量输入 + 极长深度思考 + 高 KV 缓存命中 + 极少次数的高密度长调用**；短调用（几百 token 试探轮、隐蔽后台小模型调用）不可接受。
3. **写代码前必须彻底想透，且严禁单次硬塞过多代码**
   - **读尽量多**（单轮并发全量获取），**想尽量深**（写代码前逐文件完整细节规划 + 对抗式反 Demo 自批判），**写严格控量**（每轮/每里程碑最多 1~2 个核心文件，防止单次吐码过多导致每个文件被压缩成几百行玩具 demo 或撞上 600s 网关超时）。
4. **严格自底向上一次写好（严禁 Demo-First 迭代重写）**
   - 禁止在早期里程碑写简化版构建脚本或玩具入口凑“先跑个 demo 后面再重写”；必须按真实模块依赖 DAG 自底向上逐层一次产出最终生产级模块并编译验收本层目标。
5. **零失忆（严禁官方有损摘要压缩）**
   - 彻底废弃官方 `utility_compressor`（把历史喂给 AI 写摘要必然丢失精确规范、符号与刚写的文件，且直接击穿 KV Cache）。
   - 采用 **磁盘 KV 持久化索引 + 确定性无损虚拟内存回收**，确保 AI 永远不会忘记规范和已完成的工程事实。
6. **严禁作者自写测试 + Clean-Room 形式化审查与验证**
   - 任务执行 AI（Author）必须在工具层被物理禁止创建/修改测试文件（作者写测试天然会写出“永远全绿”的敷衍测试）。
   - 审查与形式化验证必须由 **剥离全部前序对话历史的 Clean-Room AI** 基于需求、规约与修改前后压缩表示独立完成并真机运行。
7. **交互可控 + 断点可续 + 全程透明**
   - 无需用户手工调用外挂脚本；用户只需提需求，Agent 自动调度全流程。
   - 运行中支持像 Antigravity 一样的交互式纠偏（队列排队 / 快捷键立即插队纠偏）与关闭后 `/resume` 续跑。
   - 每阶段正在做什么、每轮规划/自批判内容、项目源码的压缩表示、每次 API 调用的真实输入/缓存/输出全部透明落盘可查。

---

## 2. 需求逐项清单与当前实现映射

### 2.1 模型上限释放、全流程 `HIGH` 推理与消灭短调用

| 需求项 | 详细要求 | 当前实现位置 | 状态 |
|---|---|---|---|
| Gemini 4 满血支持 | 原生支持 `gemini-4-carbon` / `hydrogen` / `neon`、`maxOutputTokens = 1,048,576`、标准网关兼容 | `packages/core/src/config/models.ts`, `defaultModelConfigs.ts`, `tokenLimits.ts`, `geminiChat.ts`, `packages/cli/src/config/auth.ts` | 已落地 |
| 全流程锁死 `HIGH` 推理 | 禁止执行轮、续写轮、IR 编译轮或 Stage-5 静默降级为 `MEDIUM` / `LOW` 或丢失 `thinkingLevel` | `packages/core/src/core/geminiChat.ts`, `packages/cli/src/nonInteractiveCli.ts`, `autonomousOrchestrator.ts` | 已落地 |
| 彻底关停隐蔽后台短调用 | 默认禁用 LLM 循环检测、后台会话摘要、Fast-Ack 与碎片子代理委派 | `loopDetectionService.ts`, `sessionSummaryUtils.ts`, `fastAckHelper.ts`, `prompts/snippets.ts` | 已落地 |
| 解除读写与命令截断上限 | 单次读文件 ≥ 20 万行（现 250,000 行 / 100MB）；Shell/工具输出上限 2MB–4MB；`MAX_TURNS = 1000` | `tools/read-file.ts`, `tools/shell.ts`, `tools/batch-ops.ts`, `utils/constants.ts`, `config/config.ts` | 已落地 |
| 批量并发原语 | 支持单轮并行读、批量命令流水线与并发调度；流式写文件用 `<<<WRITE_FILE>>>` 实时逐文件落盘，规避大 JSON 缓冲撞 600s 墙 | `tools/batch-ops.ts`, `scheduler/scheduler.ts`, `utils/streamingFileMaterializer.ts` | 已落地 |
| 断流零短调用恢复 | 遭遇偶发 502 / 断流时保留已落盘文件，并把已落盘文件内容直接内联进恢复消息，杜绝额外补读短调用 | `packages/cli/src/nonInteractiveCli.ts`, `packages/core/src/core/geminiChat.ts` | 已落地 |
| 完整线级抓包落盘 | 每次 API 调用完整保存 `request.json`、`system-prompt.txt`、`response.json` 与 `pipeline_trace.jsonl` | `packages/core/src/core/loggingContentGenerator.ts` | 已落地 |

---

### 2.2 上帝视角与高密度无损压缩表示（L0 / L1 / L2）

| 层级 | 目标与要求 | 实现与产物路径 | 状态 |
|---|---|---|---|
| **L0 全局骨架地图** | 毫秒级提取目录树、类型/函数签名与依赖拓扑，干掉盲目 `grep` | `packages/core/src/tools/repo-map.ts`（`repo_map`） | 已落地 |
| **L1 高密度无损逻辑压缩表示** | 面向 AI 消费的极限紧凑表示（允许缩写与非编程语言表达，剥离版权/注释/换行空格/大常量表/`\|\|` 链/胶水壳/重复循环），**100% 保留逻辑分支、边界、宏守卫、错误码、状态变更与 `@L起-L止` 回溯锚点**；目标 6x–15x 压缩 | 确定性引擎：`packages/core/src/tools/code-logic-ir.ts`（`code_logic_ir`）<br>批量 LLM 语义编译：`autonomousOrchestrator.ts:syncDenseLogicCache` + `scripts/compile-dense-nl.mjs`<br>内容寻址缓存：`.gemini/dense-nl-cache/<sha256>.md` | 已落地 |
| **L2 原始源码按需打包** | 分析靠 L1 压缩表示，仅在真正修改或回溯核验时按锚点批量拉取 L2 原文 | `packages/core/src/tools/read-context-bundle.ts`（`read_context_bundle`） | 已落地 |
| **压缩表示透明镜像** | 不再只隐藏在 `<sha256>.md` 里；随时可按源码目录结构浏览每个文件的压缩表示与压缩倍率 | `.gemini/compressed-ir/<relPath>.ir.md`<br>`.gemini/compressed-ir/ALL_COMPRESSED_REPO.md`<br>`.gemini/pipeline/<runId>/LIVE_COMPRESSED_REPO.md` | 已落地 |

---

### 2.3 KV 驱动的零失忆 >100W 虚拟内存引擎与缓存保护

| 需求项 | 详细要求 | 当前实现位置 | 状态 |
|---|---|---|---|
| 保护隐式 KV Prefix Cache | 85% 窗口水位以下绝不原地篡改历史消息；Turn-0 静态前缀固定，最大化 70%–99% `cachedContentTokenCount` 命中率 | `packages/core/src/context/toolOutputMaskingService.ts`, `chatCompressionService.ts`, `autonomousOrchestrator.ts`（Stage-2 连续会话不重置） | 已落地 |
| 彻底废弃官方有损 LLM 摘要 | 0 次摘要类 LLM 调用；永久 Pin 住 Turn-0 需求与规范，绝不失忆 | `packages/core/src/context/chatCompressionService.ts`, `packages/cli/src/config/settingsSchema.ts` | 已落地 |
| 默认对话 KV 落盘索引 | 每轮自动将需求、文件读写、命令日志、蓝图、不变量按确定性 KV 对持久化到磁盘（内容寻址去重） | `packages/core/src/context/contextKvStore.ts`（`.gemini/context-kv/`） | 已落地 |
| 5 级确定性无损回收（超 1M 兜底） | Pass 1 折叠旧命令日志 → Pass 2 去重过期文件副本 → Pass 3 L2 原文降级为 L1 压缩逻辑 → Pass 4 冷数据换出为 KV 指针 → Pass 5 零 LLM Clean Epoch Reboot | `packages/core/src/context/deterministicMemoryEngine.ts`, `packages/core/src/core/client.ts` | 已落地 |
| O(1) 批量无损取回工具 | 被换出到 KV 的任何文件/日志/蓝图可单次批量取回原文或高密 IR | `packages/core/src/tools/kv-memory.ts`（`kv_memory`） | 已落地 |

---

### 2.4 反 Demo 深度工程规划与控量写码机制

| 需求项 | 详细要求 | 当前实现位置 | 状态 |
|---|---|---|---|
| 单组件细粒度里程碑 | 禁止把 6–18 个无关模块塞进同一里程碑；每里程碑聚焦单一职责组件，**最多 1~2 个核心源码文件**（大型项目拆分为 35–80+ 个聚焦组件），并列明完整生产能力清单 `C1..Cm` 与边界清单 `E1..Ek` | `packages/cli/src/autonomousOrchestrator.ts`（Stage-1） | 已落地 |
| 写前 2 阶段 `HIGH` 深度规划 | 默认 `GEMINI_DEEP_THINK_PHASES=2`：<br>• **Phase 1**：逐文件详尽细节规划（数据结构、状态机、热冷路径、生命周期/回收、并发隔离、可观测性、失效矩阵）<br>• **Phase 2**：对抗式反 Demo 自批判与扩容（假设 Phase-1 蓝图因“仍偏 demo”被打回，逐文件补全所有遗漏机制再锁定） | `packages/cli/src/nonInteractiveCli.ts`, `autonomousOrchestrator.ts` | 已落地 |
| 写代码控量（禁止一次吐太多） | 读和命令合并批处理，但写代码严格控量为 **每轮最多 1~2 个核心文件**（流式 `<<<WRITE_FILE>>>` 实时落盘），复用同一 KV-Cached 会话推进下一批，防止压缩偷懒与 600s 断流 | `packages/core/src/prompts/snippets.ts`, `packages/cli/src/nonInteractiveCli.ts`, `autonomousOrchestrator.ts` | 已落地 |
| 确定性里程碑验收门禁 | 校验里程碑声明的所有源码文件与真实构建产物存在，缺失自动触发最多 2 轮修复，绝不空跑跳过 | `packages/cli/src/autonomousOrchestrator.ts` | 已落地 |

---

### 2.5 5 阶段 Clean-Room 形式化开发、审查与验证闭环

| 阶段 | 角色与隔离边界 | 输入 | 输出 | 状态 |
|---|---|---|---|---|
| **Stage 0** | 自动高密 IR 同步 | 工作区现有源码 | BEFORE 压缩逻辑快照 + `.gemini/compressed-ir/` | 已落地 |
| **Stage 1** | Spec AI（**零代码**） | 纯用户需求 + 本地工具链事实 | 外部形式化规约、不变量 `I1..Ik`、反模式 `P1..Pm`、验证需求 `V1..Vq`/`N1..Nr`、严格自底向上单组件里程碑 | 已落地 |
| **Stage 2** | Author AI（**物理禁写测试** `GEMINI_AUTHOR_NO_TESTS=1`） | 需求 + Stage-1 规约（连续 KV 会话 + KV 虚拟内存） | 最终生产级代码 + 真实目标编译通过 + 增量刷新压缩 IR 镜像 | 已落地 |
| **Stage 3** | Clean-Room Principal Reviewer（**剥离全部历史**） | 需求 + Stage-1 规约 + BEFORE/AFTER 压缩逻辑表示 | **Gate #1 先判反 Demo 架构深度与完整度**，再判 Gate #2 正确性与边界；`FAIL` 自动打回 Author 修复 | 已落地 |
| **Stage 4** | Clean-Room Verifier-Spec AI（**剥离历史**） | 需求 + Stage-1 规约 + AFTER 压缩逻辑表示 + 本地环境探测 | 高密压缩形式化验证语言（正向证明 + 反向反例/变异证明） | 已落地 |
| **Stage 5** | Clean-Room Verifier-Codegen & Runner（**剥离历史**） | Stage-4 压缩验证语义 + 本地环境探测 | 1:1 落盘可执行形式化验证套件（含 `MAX_TOKENS` 无损续写）+ 真机执行验收（失败仅允许 Author 修生产代码） | 已落地 |

---

### 2.6 交互体验、断点续跑与透明可观测性

| 需求项 | 使用方式 / 产物路径 | 状态 |
|---|---|---|
| 零手工配置启动 | 本地 `~/.gemini/.env` 与 `~/.gemini/settings.json` 自动加载（仓库外）；全局命令 `gemini`（含 `gemini.ps1` 突破 Windows `cmd.exe` 8191 字符限制）与 `--prompt-file` | 已落地 |
| 交互式纠偏（类 Antigravity） | 运行中输入消息按 `Enter` 推入排队队列；跑偏时按 `Alt+M` 立即中止当前调用并带着纠偏意见重跑当前阶段（不丢已落盘代码与 KV 记忆） | 已落地 |
| 关闭随时续跑 | 断点持久化在 `.gemini/pipeline/latest-state.json`；重新打开后 `/resume pipeline` 或 `gemini -y --skip-trust --resume-pipeline` 精确续跑 | 已落地 |
| 实时人类可读进度看板 | `.gemini/LIVE_STATUS.md`（实时展示当前活动步骤、全里程碑进度表、压缩率统计、每次 API 调用 Token 与缓存命中表） | 已落地 |
| 逐轮规划与批判可读文档 | `.gemini/pipeline/<runId>/readable/<passId>-turnNN-<phase>.md`（无需翻原始 JSON 即可直读每轮 Phase-1 规划、Phase-2 反 Demo 自批判与执行记录） | 已落地 |
| 压缩表示实时镜像 | `.gemini/compressed-ir/<relPath>.ir.md` 与 `.gemini/compressed-ir/ALL_COMPRESSED_REPO.md` | 已落地 |

---

## 3. 持续调优与验收闭环规范

1. **端到端靶场项目**：`F:\SoftwareDevelop\aetherdb`（需求文档 `F:\SoftwareDevelop\aetherdb\REQUIREMENTS.md`，目标 ~10W–20W 行级零 GUI 纯 C++20 数据库与分布式共识引擎）。
2. **职责边界**：协调者**绝不代写任何一行 AetherDB 源码**，只通过 15 分钟定时巡检与工业标杆对比审计，反哺调优 `gemini-cli`。
3. **审计第一原则（反 Demo 优先于局部找虫）**：
   - 先对照真实上游工业代码（LLVM / RocksDB / PostgreSQL / DuckDB / LZ4 / etcd-raft）判断生成组件的 **架构体量、机制完整度与真实工程深度**（短小简化玩具壳直接一票否决）；
   - 再审查具体逻辑边界、并发安全与性能缺陷；
   - 同步核验 API 遥测：`thinkingLevel=HIGH` 100% 一致、高 `cachedContentTokenCount` 命中率、零短调用、零失忆。
