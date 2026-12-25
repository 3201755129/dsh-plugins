# 项目助理（dsh-project-assistant）

> 给执行 Agent 打下手，不抢着干活：整理项目资料、维护口径、记录交接、沉淀 SOP，并在下一次会话开场把当前有效信息送到 Worker 面前。  
> **当前版本：S0/S1 + S2 简报 + S3 睡眠整理（显式 close + standard 自动收尾）+ S4 人类审批与安全应用 + S5 SOP/漂移审计/只读 lookup/问题闭环/自动 SOP 发现（仅建议）+ 人侧待审入口（UI，含“立即整理”兜底按钮、自动整理状态面板、侧边栏跨项目待审收件箱）**。已实现项目注册、有界只读盘点、文件地图、确定性简报与新会话首请求前自动注入、`/assistant close` 增量提炼（pending 提案 + 冲突问题 + 检查点 + 跨会话 SOP 建议来源），`proposals/show/approve/reject`：哈希校验、备份、原子写、审计与拒绝抑制；S5 增加 `/assistant sop` 结构化草案、`sop update` 更新草案与人类批准后新建/替换 active SOP、`/assistant audit` 基础漂移审计、`questions/resolve` 冲突闭环、自动 SOP 发现（仅在至少 2 个独立会话后给“建议起草 SOP”，不自动起草），以及 Worker 唯一只读工具 `project_assistant_lookup`。另有**不用记命令/ID 的待审胶囊+模态卡片、侧边栏跨项目待审收件箱**。**standard 且 `consolidation.auto=true`（standard 默认）的项目由 Host 调度器按空闲/检查点自动整理（D-059，2026-12-18）；strict 永不自动调用模型。S5 其余 P1（LLM 深度审计、SOP dry-run、SOP 自动更新草案、resolve 自动转提案）、P2 跨项目 SOP 库与 S6 插件详情/试点仍未实现。**

## 安装

需要 DSH Desktop 0.3.x（`engines.dsh: ^0.3.0-rc.2`；在 `0.3.0-rc.4` / Windows 实测）。从 [GitHub Release](https://github.com/3201755129/dsh-plugins/releases/latest) 下载 `dsh-project-assistant-0.1.0.tgz`，在 DSH 的 **Plugins** 页面选择该 tarball 安装；或让助手调用 `plugin_manager` 的 `install_bundle`，目标为该 tarball 的路径或 URL。

安装后按下方“当前可用命令”在项目会话中用 `/assistant init` 登记项目。工具 `project_assistant_lookup` 给 Worker 只读查询用；插件不新增密钥、不修改模型选择。

## 当前可用命令

在 DSH 对话输入框中使用人类斜杠命令（命令直接由 Host 处理，不会发给模型）：

```text
/assistant init [<root>] [strict|standard] [--state-dir <dir>]
/assistant status [<root> | --project <projectId>]
/assistant map [<root> | --project <projectId>]
/assistant brief [refresh] [<root> | --project <projectId>]
/assistant close [<root> | --project <projectId>]
/assistant proposals [pending|approved|applied|rejected|stale|failed|superseded|all] [<root> | --project <projectId>]
/assistant show <proposal-id> [--root <root> | --project <projectId>]
/assistant approve <proposal-id> [确认文本] [--root <root> | --project <projectId>]
/assistant reject <proposal-id> <原因> [--root <root> | --project <projectId>]
/assistant sop <主题> [--project <projectId>]
/assistant sop update <SOP-ID> <变更要求> [--project <projectId>]
/assistant sop list [<root> | --project <projectId>]
/assistant audit [<root> | --project <projectId>]
/assistant questions [open|resolved|all] [<root> | --project <projectId>]
/assistant resolve <questionId> <裁决/回答> [--project <projectId>]
/assistant help
```

- **init**：显式注册一个项目根（省略 `root` 用当前会话目录）；规范化真实路径；默认 `strict`；创建 `<root>/.dsh-assistant/` 下的状态、首版有界盘点与文件地图。不创建缺失的权威文档。
- **status**：项目/模式/最近索引/关键文件健康/引用问题/最近简报/待审提案数/未解冲突数/上次收尾整理（自动/手动）与最近失败/自动整理开关、空闲阈值、用量、调度心跳与重试时间。按当前目录解析项目，或显式 `root` / `--project <id>`。
- **map**：重新盘点并刷新 `state/file-index.json` 与 `reports/file-map.md`。
- **文本盘点编码容错（2026-12-18，D-058）**：带 BOM 的 UTF-16LE/BE 文本候选会先正确解码再抽取标题/摘要/引用（`contentHash` 仍对原始字节计算）；引用目标含 NUL 等控制字符时丢弃，个别畸形引用只记 `unsafe`，不会中断整次 `init`/`map`。未带 BOM 的 UTF-16 仍按 UTF-8 解码，不承诺自动识别所有旧编码。
- **brief**：显示最近简报缓存（首次缺失会生成并保存；不注入）。`brief refresh` 重读权威材料、写缓存/报告；hash 有变化时经 `agent.inject` 排队更新（空闲不唤醒；运行中下一步边界生效）；相同 hash 不重复追加。
- **close**：**立即**对当前会话执行一次收尾整理（手动兜底/覆盖自动安排，S3）。strict 下这是唯一入口；standard 且 `auto=true` 时 Host 还会按空闲/检查点自动整理（见下文）。显式 `sop`/`sop update` 也会调用已配置模型。
- **proposals**：列出提案摘要（默认 `pending`；可指定状态或 `all`）。只读。
- **show**：显示完整提案（状态、目标/baseHash、拟追加内容、证据、备份/拒绝/应用信息）及当前目标哈希是否仍匹配；只读。
- **approve**：**仅人类命令**明确批准并尝试应用；见下文 S4。可选确认文本用于高风险/带未决问题的提案。
- **reject**：**仅人类命令**拒绝并记录原因/时间/操作人；不改目标文件。
- **sop**：显式起草 SOP 草案（调用模型 1–2 次；只写 pending `create_sop` 提案，0.1 draft，不写 docs/SOP）；`sop update <SOP-ID> <变更要求>` 为现有 active SOP 生成下一 minor 版本的 pending `update_sop` 整篇替换草案；`sop list` 只读列出 SOP 状态、pending 草案与跨会话建议候选。批准后由人类 `/assistant approve` 新建或备份旧版后替换 `docs/SOP/<id>.md` 并转为 active。
- **audit**：基础确定性漂移审计（不调用模型、不修改权威文件），写 `reports/audit-*.md` 与 job/audit。
- **questions / resolve**：列出 open/已解决冲突问题；`resolve` 仅记录负责人回答并关闭问题（state/audit only，不写权威文件）。
- **help**：命令与边界。

省略 root 的命令以当前会话工作目录为基准；相对 root 相对当前会话目录解析。

- **一次粘贴多条命令（2026-12-17）**：同一输入内每行一条，第二行起每行以 `/assistant` 开头即可按顺序逐条执行，例如 `/assistant init . strict` 换行 `/assistant status`。整批先做语法检查（任一行语法错误则整批都不执行）；某条运行失败仍继续后面的行，但整批以 `error` 结算，全部成功才 `success`，输出按条标注并汇总成功/失败数。引号内的换行仍属于该条命令的参数。

## S2：新会话自动注入（brief）

- `agent/pre-step`（`{ prepend: true }`）中 `await next()` 后，把 `source.kind='project-assistant-brief'` 的合法 `UserMessage` 折入 `decision.messages`；与首个用户消息同步提交，不预写 inbox，不额外开 step。
- 仅顶层会话（`session.header.origin === undefined`）；`requestHeader()===undefined`；当前 surface 无既有 brief；本轮 batch/inbox 无 brief；无可用权威材料不注入；空/拒绝/取消跳过；任何异常原样返回 decision，绝不影响 Worker。
- `source` 含 `form: 'initial' | 'refresh'`、`refresh`、`briefId`、`briefHash`、`projectId`、`generatedAt`、`tokenEstimate`、`maxTokens`、`tokenEstimator`、`supersedesBriefHash`、`sources:[{path,sha256}]`。
- 简报来源仅：`handoff.md`（阶段/当前状态/下一步/阻塞）、`decisions.md`（active D-xx）、`todo.md`（未完成）、状态明确的 active SOP、`state/questions.json` 的未决数量。**不读 `proposals/`、不读 pending 候选/问题正文、不重复 AGENTS 原文、不把 draft/reviewed/pending SOP 当生效。**
- 预算默认 `brief.maxTokens=1000`（最小 64）；`maxTodoItems=5`、`maxRecentDecisions=5`；估算器 `conservative-cjk-v1`（CJK/全角≈1 token/字，其余≈0.34/字符，向上取整），不是 provider 精确 tokenizer。超预算按完整条目停止并写截断标记；小预算退化为短提示；`tokenEstimate <= maxTokens` 必须成立。
- `briefHash` 排除生成时间；`/assistant brief` 不自动刷新；只有 `refresh` 或新会话注入才更新。

## S3：收尾整理（`close`：显式兜底 + standard 自动）

### 自动收尾调度（D-059，2026-12-18 实装）

**触发、执行、审批分层**：`mode='standard'` 且 `consolidation.auto=true`（standard 默认）时，Host 调度器自动对已注册项目下的顶层用户会话做增量收尾；`strict` 永不自动调用模型（即使 config 写了 `auto:true`），standard 也可显式 `auto:false` 关闭。自动作业与 `/assistant close` 复用同一个 `runCloseJob`：只写派生状态（待审提案/问题/报告/作业/检查点），**不自动应用、不改权威文件、不向 Worker 注入消息**；提案仍必须由人类 `/assistant approve` 才生效。

- **触发分层**：主路径是每 **60 秒**一次的检查点兜底轮询（不依赖事件送达）；`agent/pre-step` 唤醒、`agent/status→idle`、`workspace/session-archived` 只做额外 kick（同步返回的 fire-and-forget，15 秒节流），事件丢失/重复由下一轮检查点对账。插件启动约 8 秒后先补扫一次；Desktop 退出不保证收尾完成，下次启动补做。
- **候选**：仅 `header.cwd` 能经 registry 唯一解析到本项目的会话；跳过 `origin=subagent|side`、`isSeeded=true`、`delegationDepth>0`；仅当 `sessionQuery.listEvents` 浅探（只用 seq/type/time，不读正文）显示检查点之后有增量、最后一个 turn 边界不是 `turn/start`（没有开放中的 turn；读取快照后再验证一次）、最后事件时间距今 ≥ `consolidation.minIntervalMinutes`（默认 10 分钟），且该会话的 live Agent 状态不是 `running`。每个项目每轮最多启动 1 个 close job。无证据的增量（brief 注入、`/assistant` 命令等）不调用模型，只推进检查点（job 记 `succeeded`、`calls=0`、`result.note='no_evidence_events'`）。
- **首次启用基线**：每项目第一个自动轮次只记录 `state/auto.json.baseline.floors[sessionId] = 当时 upToSeq`，不调用模型；之后只自动处理 `seq > max(checkpoint, baseline floor)` 的增量。启用前已存在的历史不会被自动外发；显式 `/assistant close` 不带 floor，在自动作业之前仍可处理完整历史（基线不改写 checkpoint）。基线之后新建的会话没有 floor，从 seq 0 开始自动处理。基线捕获失败的会话记 `floors[id]=null`，重试捕获期间不处理。
- **幂等与失败恢复**：成功/跳过/partial 后检查点只推进到已完整处理的块，下一轮自然续跑。失败不推进检查点；按会话记 `consecutiveFailures`，`nextEligibleAt = now + autoFailureBackoffMinutes × 2^(n-1)`，上限 `autoMaxBackoffMinutes`；`PROJECT_BUSY`（与手动 close/审批共用项目锁）不计失败，只延后 60 秒再试；成功后 streak 清零。自动 job 写 `trigger:'auto'`（手动 close 为 `'manual'`），失败 job 同样带 trigger 与已消耗 usage（`AssistantError.details.job` 供调度器记账）。
- **预算**：每项目滚动 1 小时最多 `autoMaxRunsPerHour`（默认 6；只计实际调用模型的 auto attempt）与本地自然日最多 `autoMaxTokensPerDay`（默认 200000 tokens，含失败 attempt 已记 usage）；任一上限已达则跳过该项目本轮。上限 0 视为不允许自动调用。用量记录在 `state/auto.json.attempts`（保留 48 小时、最多 200 条）；失败 attempt 的 usage 取自 runner 附在错误上的 job。
- **可见性**：`/assistant status` 与待审模态显示自动开关及原因、空闲阈值、上次整理（自动/手动、状态、覆盖到 seq）、本小时/今日用量、调度心跳与异常、失败码与自动重试时间、基线说明。`state/auto.json` 是派生调度状态；损坏时记 `auto.state_reset` 并重建调度状态（不影响提案/检查点）。
- **手动兜底**：`/assistant close` 与 UI“立即整理”始终可用（strict 唯一入口）；仍先内联确认，仍走同一项目锁/检查点/审计。partial 后会自动续跑，也可点“立即整理”。
- **边界/未做**：不做自动审批；不做跨项目共享自动调度状态；不扫描未注册目录；“空闲”以会话事件时间 + turn 边界 + live agent 状态估计，不是宿主空闲事件保证（事件只做 kick）。自动 SOP 发现现在也会消费自动 close 的观察（仍然仅建议）。真实 live 验证见下文与 `out/auto-live-status-2.json`。

### 显式 `/assistant close` 流程（手动兜底；自动复用同一 runner）

**流程**（auto 由调度器以 `trigger:'auto'` 调用；手动/ strict 由人类命令触发，`trigger:'manual'`）：

1. **项目锁**：`jobs/project.lock` 排他创建；心跳超过 30 分钟视为 stale 可接管；fresh lock 时返回 `PROJECT_BUSY`，不调用模型、不推进检查点。审批应用未来复用同一锁。
2. **冻结 raw log 快照**：经 `sessionQuery.readSession(sessionId)` 读取会话完整 raw log，冻结 `upToSeq = events.at(-1).seq`；只处理 `(lastProcessedSeq, upToSeq]`。检查点 `lastProcessedSeq > upToSeq` 会安全失败。
3. **证据过滤**：只保留真实用户消息（`source.kind='user'`）、assistant 文本、tool/call、tool/result、非 `/assistant` 的人类命令、error/aborted/interrupted 的 turn/end；跳过所有上下文注入（含 brief）、runtime/系统消息、流式 attempt、请求头/标题等低价值事件。文本按类型上限（用户/助手 1600 字符、工具 1200 字符）截断，记录完整 hash/截断/redaction 计数；**敏感值先脱敏再进 prompt**。
4. **分块**：在证据边界分块，按 `consolidation.maxInputTokens`（默认 16000）扣掉固定 system/schema/既有口径后的预算；单条超预算报 `EVIDENCE_TOO_LARGE` 而不是丢弃最早段；`maxCallsPerJob`（默认 4，含重试）限制本次调用数。超出时任务 **partial**，checkpoint 停在最后一个完整处理块。
5. **模型调用**：仅 `ctx.llm.stream`，模型路由来自 `agentDefaultModel.currentSelection()`（不保存选择、不读密钥）；`consolidation.model` 可用 `"provider/model"` 或 model id 覆盖；固定 system prompt、一条 user 证据包、无 tools；不继承默认 `reasoningEffort`；`temperature`/`maxOutputTokens` 来自配置；超时 180 秒。流内 usage/finish 自累计；`max-tokens`、`error`、`aborted`、缺 finish 均不用本次输出；但适配器会把已收集的 usage 附在错误 `details` 上，close/sop runner 在调用抛错时仍计入 `job.usage.calls/tokens`（未收到 usage 时 tokens 只能记 0）。
6. **严格校验**：只接受严格 JSON（不去 Markdown 围栏、不从自由文本救规则）；根 schema 不符抛 `LLM_SCHEMA_INVALID`，每块最多重试一次（计入调用数）。逐候选校验 kind/authority/confidence/文本长度；**evidence 必须是本块 `fromSeq..toSeq` 内存在且至少命中一个本包证据事件的 seq 范围**；非法候选/敏感候选丢弃并写原因（不含原值）。`summary` 也会敏感脱敏。
7. **冲突与去重**：
   - 与现行 active 决策重述/包含关系 → 重复，忽略（不新建）。
   - 与 active 决策可能冲突（模型 `conflictHints` 指向有效 existingItemId，或确定性启发式：共享中文主题 bigram 且值 token/改变标记/极性不同）→ **只生成 `open` 问题**，保存旧口径引用/来源与新证据引用；**不生成提案**，不把冲突候选写进简报或权威文件。`detectConflict` 条件保守，未命中则不臆断冲突。
   - 同一 `dedupeKey`（type|target|规范化 statement 的 SHA-256）已有 pending/approved 提案 → 合并新增 evidence（按 sessionId+seq 范围），不新建；已 applied → 重复忽略；已 rejected 且 evidence 的 seq 范围+quote 没有新增 → 抑制；只有新证据才重新提案并记录 `previousRejection`。
   - 同一 job 内重复候选由同一 pending 合并逻辑处理；`maxPerClose` 只限制本 job 新建提案数，超出记 `deferred`。
8. **提案**：仅两种 append-only pending 提案：`append_decision` → 目标 `decisions.md`，`update_handoff` → `handoff.md`。目标路径由插件白名单决定（不信任模型 suggestedTarget）；保存 `target.baseHash`（当前文件 SHA-256）、拟追加 Markdown、why、evidence、risk=medium、createdAt/expiresAt、dedupeKey、previousRejection。**不执行 apply、不修改权威文件、不自动批准。**
9. **问题与报告**：冲突问题写入 `state/questions.json`（open；相同 questionKey 合并 evidence）；`reports/close-<job>.md` 写覆盖/用量/模型摘要（标“未核实”）/提案/问题/重复/丢弃/partial；`jobs/job-close-*.json` 写状态/用量/覆盖/结果/错误；audit 只追加事件类型、计数、hash、ID、错误码，不含 prompt/正文/秘密。
10. **事务与幂等**：先锁 → 快照/证据 → 全部选中块成功 → 对账并写提案/问题/报告/job；**最后**写 checkpoint。任何模型/校验/取消/读取失败：job=failed、checkpoint 不推进、不写半套新提案；重试重新处理同一增量，靠 dedupeKey 合并。partial 只推进到最后完整块；重跑从下一 seq 继续；无新事件时 `skipped`、不再调模型。

**输出位置**

```text
<root>/<stateDir>/
  project.json / config.json
  state/file-index.json / state/brief.json / state/checkpoints.json / state/questions.json
  state/auto.json                                  # 自动调度派生状态：基线/会话节流/尝试/心跳
  proposals/<proposalId>.json / proposals/<proposalId>.md   # 状态机真相 + 人读摘要
  reports/file-map.md / reports/brief.md / reports/close-<jobId>.md
  jobs/project.lock / jobs/job-close-<...>.json / jobs/job-approve-<...>.json / jobs/job-reject-<...>.json
  backups/<path>@<timestamp>.bak        # 仅在 approve 成功备份后出现（字节级旧版本）
  audit/events.jsonl
```

`state/checkpoints.json` 记录每 session 的 `lastProcessedSeq`、最后事件 hash、`covered` 范围、`status: complete|partial`、`lastJobId`。报告/提案/问题全部是派生物或待审数据，**不是权威规则**。

## S4：人类审批与安全应用

只有 `/assistant approve` 会在满足全部检查后追加权威文件；`reject` 只改提案状态。两者都是人类斜杠命令，**不注册为模型工具**，Worker 无法调用；没有自动批准/应用路径。

**`approve <proposal-id>` 顺序**（命令内同步执行，持 `jobs/project.lock`；与 close 共用项目锁）：

1. 读取 `proposals/<id>.json`；只接受 `pending`（或上次崩溃留下的 `approved` 未应用）；其他状态拒绝且不改文件。
2. 过期（`expiresAt`）→ 标 `stale`（`staleReason=expired`），不写目标、不建备份。
3. `risk=high` 或 `questions` 非空 → 必须在命令中给确认文本（`approve <id> "确认文本"` 或 `--confirm`），否则 `PROPOSAL_NEEDS_CONFIRMATION`，不建备份、不写目标。
4. 只支持 S4 子集：`append_decision → decisions.md`、`update_handoff → handoff.md`，且 `change.mode='append'`。其他类型/目标/替换/新文件/空内容 → 标 `failed`（`UNSUPPORTED_CHANGE`），不写目标。
5. 读取目标当前字节，SHA-256 必须等于 `target.baseHash`；**不匹配 → 标 `stale`（`base_hash_mismatch`），保留外部版本，不建备份、不写目标**（夹具 C）。
6. 生成新字节（见编码/换行）；此时才把提案记为 `approved`（`decidedAt/decidedBy/decisionCommandId/confirmation`），写审计 `proposal.approved`。
7. **备份**到 `backups/<target>@<timestamp>.bak`（`createStateBytesExclusive`，不覆盖同名）；写后回读比对旧哈希；失败 → 标 `failed`（`BACKUP_FAILED`），目标未动。
8. **原子写**：同目录临时文件 → fsync → rename 替换目标（`ProjectFS.writeUserBytesAtomic`，只允许根内已有常规用户文件，拒绝链接/状态区）；写完回读目标计算新哈希，必须等于预期。写入/回读/哈希失败 → 尝试用备份原字节恢复并回读校验；标 `failed`（`WRITE_FAILED`/`VERIFY_FAILED`），记录 `restored`，**不标 applied**。
9. 成功：提案 `applied`（`appliedAt/appliedHash/backupPath/backupHash/encoding/eol/decidedAt/decidedBy/decisionCommandId`）；写 `proposal.applied` 审计（目标、旧/新哈希、备份、命令 id、actor）；写 `jobs/job-approve-*.json`（`succeeded`）与 `job.completed`。**只有这里才产生 applied 状态。**
10. 应用成功后 best-effort **重建文件索引与简报缓存**（`_scanAndPersist` + `generateBrief(reason=post_apply)`）；重建失败只记录 `cache.rebuilt` 警告，不回滚已应用写入，提示手动 `/assistant map` / `/assistant brief refresh`。

**编码/换行（`lib/core/approval-encoding.js`）**：

- 已有目标字节**逐字节保留**，只对追加片段编码；`append` 永不替换/删除原内容。
- 支持 UTF-8、UTF-8 BOM、UTF-16LE/BE；保持原换行风格（CRLF/LF）；原文末尾无换行时先补一个目标风格换行再追加；BOM 不重复。
- 其他编码（例如旧 GBK）：若追加内容为纯 ASCII 可安全按字节追加；**非 ASCII 追加 fail-closed 为 `UNSUPPORTED_ENCODING`，标 failed，不改目标**（不调用 shell/转码子进程，避免乱码或引入依赖）。需要支持 GBK 中文追加时先人工转 UTF-8 或等后续引入明确编码依赖；不要把它当作已支持。

**拒绝 `reject <id> <原因>`**：只接受 `pending`；原因必填（脱敏/截断至 500 字符）；写 `rejected`、`rejectionReason`、`decidedAt/decidedBy/decisionCommandId`；写 `job-reject-*.json` 与 `proposal.rejected`/`job.completed` 审计；不动目标、不建备份。S3 的抑制逻辑读取这些字段：同 `dedupeKey` 且 evidence 的 seq 范围+quote 未新增时不再自动提；出现新独立证据时重新生成的提案带 `previousRejection`。

**`proposals/show`**：只读。`proposals` 默认 pending；`show` 显示当前目标哈希是否匹配 baseHash。应用后 `baseHash` 仍是应用前哈希（用于审计/防覆盖），`appliedHash` 是新真相；再次 approve 已 applied 提案会报 `PROPOSAL_NOT_APPROVABLE`。

**S4 边界**：仅 `append_decision→decisions.md`、`update_handoff→handoff.md` 的 append-only 提案由 S4 应用；S5 另加 `create_sop`（新建 docs/SOP 文件）与 `update_sop`（替换既有 SOP，备份旧版本）审批分支。`replace_region`/`new_file`（非 SOP）、`update_rule`、SOP 自动更新草案、`/assistant audit` 的 P1 深度检查仍未实现。`handoff` 追加内容可能不被 handoff 状态解析识别为独立状态段；仅按原样追加。

## S5：SOP 工程、基础漂移审计、问题闭环与只读 lookup

### `/assistant sop <主题>`（显式、调用模型一次）

- 负责人显式命令才调用已配置模型（与 close 共用 `consolidation` 的 model/token 预算/温度；不新增密钥，模型无工具）。输入是生效决定、handoff、todo、已有 SOP 与文件地图摘要（敏感模式先脱敏）；模型必须返回严格 JSON，缺信息写 `待确认`，不得编造命令/路径。
- 确定性模板生成 0.1（draft）SOP Markdown：名称/版本/状态/负责人、目的与范围（何时适用/不适用）、输入与前置、工具/脚本/权威口径、步骤（动作→命令/预期→检查点）、失败分支/升级、验收证据、常见坑、待核对事项、来源与变更记录。
- **静态检查**：模板/元数据完整、`状态：draft`/`版本：0.1（draft）`、至少一步、无敏感内容（凭据/受试者编号等直接拒绝且不保存原文）、`tools[].path`/`sources[].path` 逐项验证存在性；警告（`待确认`、引用未验证、缺来源等）写入提案 `questions` 并令 `risk=high`。
- 只写 `state/proposals/<id>.json|md` 与 `reports/sop-<job>.md`、`jobs/job-sop-*.json`、audit；**不写 docs/SOP**，不改变 lookup/简报。批准前 Worker 查询不到草案。
- 负责人 `/assistant show <id>` 审阅，`/assistant approve <id> [确认文本]` 批准：再次静态检查 → 若 warnings/高风险需确认文本 → 目标必须不存在（已存在则 stale，不覆盖）→ 原子新建 `docs/SOP/SOP-*.md` → 回读哈希 → `状态：active（负责人批准生效）`、`版本：1.0（active）`、生效日期 → proposal applied + job/audit → 重建索引与简报（生效 SOP 进入简报索引）。**新建文件无旧版本可备份**。
- `/assistant sop list` 只读显示 docs/SOP 文件状态（active/draft）、pending SOP 草案与跨会话“建议起草 SOP”候选；不调用模型。

### `/assistant sop update <SOP-ID> <变更要求>`（显式更新草案）

- 只接受项目内**唯一 active** 的 `SOP-*` 编号，目标路径/ID/负责人取自该文件；不提供按任意路径更新。旧目标必须为有效 UTF-8、完整模板结构、旧版本可解析（`major.minor`）、未命中敏感扫描；失败在调模型前返回。同一目标已有未过期 pending `update_sop` 时不再调用模型。
- 显式调用已配置模型（与 close 共用 `consolidation` 配置；实际按系统提示 + 完整旧 SOP + 材料 + 用户要求做保守 token 估算，超过 `maxInputTokens` 时拒绝而不是截断旧文；尝试次数同时受硬上限 2 与 `maxCallsPerJob` 限制）。模型返回完整字段，缺少信息写 `待确认`；整篇替换而非 diff。
- 只写 pending `update_sop`（`change.mode=replace_file`，`target.baseHash` 为旧文哈希，`sop.baseVersion` → `sop.targetVersion`，草案版本如 `1.1（draft）`）。更新提案始终 `risk=high`，批准必须提供确认文本；静态检查 warnings 进入 questions。不写 docs/SOP，pending 草案不进入 lookup/brief，旧 active 仍生效。
- 批准时重新验证：旧目标存在、严格 active、旧 ID 与 `baseVersion` 匹配、`baseHash` 未变、新文 ID/版本为原 ID 与 `targetVersion`；然后复用“旧版备份 → 原子替换 → 回读 → 审计/提案/作业 → 索引/简报重建”。版次仅自动递增 minor（1.0→1.1、1.1→1.2），不支持改 ID/路径或自动 major 升级；旧版本只留 `state/backups`，新文变更记录会记录基于哪一版更新但不承诺完整合并旧变更史。

### 自动 SOP 发现（P1 第一片：仅建议候选）

- 显式 `close` 的严格 JSON 中，`sopSignals` 记录 `processKey`、标题、短步骤、成功信号、证据 seq 与 confidence；无步骤或无证据的信号丢弃，命中敏感扫描的信号不保存/不展示。
- close 成功后，把有效信号按宿主可复算的**归一化有序步骤序列哈希**确定性聚合到派生状态 `state/sop-candidates.json`；模型给出的 `processKey` 只作别名保留（`processKey`/`processKeys`），不参与跨会话硬分区，避免独立会话对同一流程给出不同自由文本键时漏合并。同一流程必须来自**至少 2 个独立 sessionId**（同一会话多次/多块只算一个）且带成功信号，才标记为 `suggested`；否则仅内部 `watching`，不对外展示。证据/job/session 去重，状态文件有上限。
- 仅在 close 结果/报告与 `/assistant sop list` 显示“建议起草 SOP：…”；**不新建提案、不写 docs/SOP、不进 lookup/brief、不自动安装任何工具**。需负责人显式 `/assistant sop <主题>` 才进入现有草案流程。该聚合不新增模型调用，仅在显式 close 时运行。
- 通用 close 的候选准入门槛：只把有长期价值、值得更新权威材料的决定/规则/持久状态/坑/下一步作为候选；例行完成汇报、流程成功复述、确认收到、是否调用工具/改文件等对话元信息在提示词中明确排除，并由 `close-protocol.js` 保守过滤（丢弃原因 `conversation_meta_noise` / `sop_signal_restatement`）。过滤只针对上述明显噪声，不宣称能识别所有语义噪声；被丢弃原因只记索引/原因，不落候选正文。
- 限制：是否“重复成功流程”取决于 close 模型给出的步骤/成功信号，可能误报或漏报；只支持单项目内跨会话；真实双会话已做合成验收（2026-12-17，见根工作区 `out/p1-discovery-live-evidence.json`），但不代表误报率已验证。

### `/assistant audit`（基础 P0，确定性）

- 只读检查：必需权威文件缺失/为空/占位、handoff 超过 14 天未更新、pending 提案过期、stale 累积（≥3）、open 问题超过阈值（>3）、文件地图中的坏/越界/链接引用、索引相对权威 mtime 过期、简报来源哈希过期/未含生效 SOP、最近 ≥2 个作业连续失败；并展示 strict/auto/模型调用信息。
- 只写 `reports/audit-<timestamp>.md`（级别 high/warn/info + 检查 + 证据 + 建议）、`jobs/job-audit-*.json`、audit；**不调用模型、不改任何权威文件、不自动修复**。P1 语义矛盾/规则↔流程覆盖 LLM 深度审计未实现（报告明确声明未运行）。

### `/assistant questions` / `/assistant resolve`

- `questions [open|resolved|all]` 只读列出 `state/questions.json` 问题（默认 open）；open 问题只计数量进入简报，不注入内容。
- `resolve <questionId> <裁决/回答>` 仅人类命令：将 open 问题置 resolved，记录回答（脱敏、最多 500 字）、时间、操作人、commandId、审计 `question.resolved`；只改状态区，不改 decisions.md。问题的裁决要成为生效口径，仍需另行 `/assistant approve`（或后续 close 生成提案）。重复 resolve/未知 ID/空回答错误关闭。

### Worker 只读工具 `project_assistant_lookup`

- **唯一新增模型工具**：`project_assistant_lookup(query, kinds?)`，`kinds` 可为 `status/decision/sop/handoff/todo`。只读当前会话所属已注册项目；查询生效决定、handoff 状态/下一步/风险、未完成待办、生效 SOP（标题/版本/路径/关键步骤摘要）与概览，返回来源路径与行号；Worker 再用常规读文件工具看全文。无 query 返回概览。
- **不返回** pending 提案、候选、拒绝/失效条目、open 问题正文或审计/日志秘密；不提供 approve/reject/apply/close/sop 生成工具；写权威仍只可能来自人类 `/assistant approve`。
- 该工具通过可选 `ctx.inject(['tools'], …)` 注册；宿主无 tools 服务时命令/brief 路径仍可用。

## 人侧待审入口（UI：胶囊 + 模态卡片）

不需要记命令或提案 ID：只要**当前会话工作目录所属的项目已注册**，输入框下方就会出现一个小胶囊：有 pending 时显示“项目助理有 N 处修改待你确认 · 查看”；0 pending 且自动整理已开启时显示“项目助理 · 自动整理已开启 · 查看”，否则显示“项目助理 · 仅手动整理 · 打开”。未注册项目**不显示**，不打扰普通会话。

- 点击胶囊打开模态：每张卡显示标题、类型（追加决定/更新交接）、风险、目标路径、证据数/seq、目标哈希检查、为什么、拟追加内容。待审内容为空时仍可打开模态查看自动整理状态并使用“立即整理”。
- **自动整理状态面板（D-059）**：模态待审卡上方常驻一块只读状态区（来自 `/project-assistant/review` 的 `auto` 字段）：自动整理已开启（standard）/strict 仅手动/standard 已关闭；上次整理时间、自动或手动、成功/无新增/失败、覆盖到 seq；本小时 x/limit 次与今日 tokens/limit；仅处理启用后新增增量的基线提示；调度心跳（及异常）；失败码与自动重试时间（不早于何时）。文字用 `auto.*` 中英文 locale key。
- **立即整理（原“整理当前会话”，现降级为兜底）**：模态右上角与空态都有“立即整理”按钮，0 pending 时胶囊文案为“项目助理 · 自动整理已开启 · 查看”（自动开启）或“项目助理 · 仅手动整理 · 打开”。点击先内联确认（说明会读取上次检查点后的会话增量、调用已配置模型、可能需要几秒到几十秒、产生模型费用、不修改权威文件）；确认后显示不确定进度条，调用人类 `/assistant close` 命令，完成后刷新列表并给出结果。成功会显示新增待审提案/冲突问题数量（冲突问题仍由 `/assistant` 处理；不进入此待审列表）；失败（如模型输出截断、无模型可用、项目忙）显示通俗原因 + 可折叠“技术详情”。
- **批准并应用**：先内联二次确认（提示将向哪个目标追加、会先备份）；高风险或带未决问题的提案需填写确认说明。确认后调用人类 `/assistant approve <id>` 命令；成功/失败结果显示在模态顶部，并自动刷新列表。
- **拒绝…**：提供三个快捷原因（暂不需要 / 不符合现行口径 / 内容不准确，需修改）+ 可编辑文本框；原因必填；确认后调用 `/assistant reject <id> --reason …`，目标文件不变。
- **目标文件已变化/未知时卡片提前显示黄色警告且不提供“批准并应用”**，只显示“重新校验目标”+“拒绝…”；刷新后若目标已恢复匹配才可批准，避免“已变化却仍提示将追加”的矛盾（轮询/刷新期间状态变化也会被重新拦截）。
- 操作结果用通俗本地化摘要（如“已拒绝，目标文件未修改。”“已批准并应用，备份与回读校验已完成。”）；原始命令输出/内部 ID 放在可折叠“技术详情”里。成功/错误后自动回到顶部让提示可见。目标变化时 `approve` 命令自身仍会安全返回 `PROPOSAL_STALE`（不覆盖当前文件）。
- 底部说明“只显示 pending 提案；已应用、已拒绝或已失效的提案不再出现”；无 pending 时显示空态，关闭后胶囊消失；Escape/点遮罩关闭（操作进行中不关闭）。

**架构与安全**：

- Client 半 `client.js` 通过 `conversation.composer.dock` slot 注册；Client Slots 检查可见 `project-assistant-review` occupant；使用 `useDocumentPortal` 渲染模态；只用主题 token；中英文文案走 Client locale；不引入 Harness Client 基元包；不写 DOM 之外区域、不改 app root。
- 读取：同源/可信 Host 围栏的只读 GET `/project-assistant/review?sessionId=…`（`review-routes.js`）。未注册项目返回 `registered:false`；已注册项目另带派生 `auto` 状态对象（由 `service.getAutoInfo({cwd})` 只读组装）。不写任何状态、不产生 session 命令事件；没有 HTTP mutation 路由。
- 批准/拒绝：经 `ctx.remote.commands.execute(sessionId, '/assistant approve …'|'/assistant reject …', [])`，走既有认证人类命令路径（仍记录 command/run/done、commandId、actor、审批审计）；Worker 没有审批工具，也不能借未认证 HTTP 路由伪造审批。
- 轮询仅每 12 秒一次只读 GET，并在 `command/executed`（assistant 命令）时刷新；不唤醒 Agent、不调用模型、不修改提案。
- 该入口现同时支持 S4 append-only 提案与 S5 `create_sop`/`update_sop` 卡片（newFile gating、新建/更新文案与确认文案、create_sop 专用成功回执，不再误称新建有备份）。2026-12-17 真实冒烟已目视 `create_sop` 待审卡、高风险确认说明 input 的真实键盘输入（CUA `typeText` 写入 Portal input）与批准新建 active SOP；暗色与窄屏仍未实测。
- **跨项目待审收件箱（侧边栏）**：侧边栏底部有全局入口（inbox 图标 + “项目待审” + 总待审数 badge；0 条无 badge；读取失败显示 `!`；折叠 rail 仅图标）。点开是“项目助理 · 待审收件箱”：按已注册项目分组（项目名、根目录、条数；组头 sticky），卡片与当前会话待审卡相同；确认面板与回执带项目名/根目录；批准/拒绝显式带 `--project <projectId>`，仍走认证人类命令 RPC；只读 GET `/project-assistant/inbox`；**不提供跨项目整理/close**（整理仍在各会话输入框入口）。单个项目状态读取失败会显示该组错误与“数量不完整”，不影响其他项目；只有**当前正在主对话视图**（`usePanelInfo.activePanelId === null` 且有 mainView 会话）才能取命令会话，Plugins 页等非会话视图或没有活动会话时只读查看并禁用动作（卡内提示）。空态/没有登记项目都有提示。

## 安全边界

- 只读 `<root>` 内经边界检查的用户文件；不跟随符号链接/联接点；路径解析到真实路径并验证仍在根内。
- 自动写入仅限 `<root>/<stateDir>/` 与宿主登记索引。`close`/`sop` 只写状态区；唯一写权威文件的路径是**人类显式 `/assistant approve`**：append 走 baseHash 校验 → 备份 → 原子写 → 回读校验 → 审计；SOP 新建先用静态检查并确认目标不存在 → 独占原子新建 → 回读 → 审计（无旧版本备份）；SOP 更新走 baseHash → 备份旧版 → 替换 → 回读 → 审计。`resolve`/`audit`/lookup 不写权威文件。Worker 只有只读 lookup 工具，无审批/写入工具。
- **D-042 权威路径写保护（插件级 tools.guard，不是 OS 边界）**：Host 在可选 `ctx.inject(['tools'], …)` 中另注册一个同步、单调的 `ctx.tools.guard`。对当前 Host registry 已登记项目，本机 `write`/`edit`（`file_path`）与 `apply_patch`（input 中 Add/Update/Delete/Move 目标）命中 `decisions.md`、`handoff.md`、`todo.md` 或 `docs/SOP/**`（含尚不存在的新建目标）时，在 `tools/pre-execute`/审批之后、工具体之前拒绝，返回 `ProjectAuthorityGuardError` / `PROJECT_AUTHORITY_WRITE_DENIED`。相对路径按 Agent session cwd 解析，处理 `~`、`.`/`..`、Windows 大小写，并用 realpath 跟随文件/目录符号链接、联接点；registry 损坏时对受守卫工具 fail-closed；项目会话中指向非本机执行主机的此类调用也 fail-closed。其他路径与非受守卫工具不受影响；取消登记/禁用插件即失效。**限制**：只覆盖本机 `write`/`edit`/`apply_patch` 三个普通文件工具；`pwsh`、持久终端、`cua_run_code`/PTC、自定义或 MCP 写入工具、硬链接别名不在门内；固定保护约定路径 `docs/SOP`，不读取项目自定义 `sop.dir`。更强隔离需把项目会话设为 `read-only` / 去掉这些工具，不能把本 guard 当完整权限隔离。人类 `/assistant approve` 是 Host 命令直接写文件，不经过 tools 管道，仍正常应用。
- 默认 strict；常规轮次、`init/status/map/brief/refresh/audit/questions/sop list` **不调用 LLM**。strict：只有人类显式 `/assistant close`、`/assistant sop <主题>` 与 `/assistant sop update` 才调用已配置模型。standard 且 `consolidation.auto=true`：Host 调度器在空闲且检查点后有增量时自动调用模型做收尾整理（仅生成待审提案/问题；受基线、项目锁、每小时次数与每日 token 预算、失败指数退避约束）；自动 SOP 发现消费 close（含自动）的观察并做确定性聚合，不额外发起模型调用。
- Worker 唯一模型工具是只读 `project_assistant_lookup`（不返回 pending/候选/审计秘密）；Worker 不能触发 close/sop/refresh/approve/reject/apply。`/assistant` 只来自人类斜杠命令入口；命令处理器从宿主取得 `commandId`/当前会话，不信任消息正文里的“我是负责人”。
- 敏感模式（凭据赋值、Bearer、sk-/ghp 前缀、受试者编号、身份证号）用于 prompt 前脱敏、候选丢弃与摘要脱敏；不是完整 DLP，敏感数据不应进入日志/夹具。
- 测试只用合成/去标识夹具；不要把真实临床数据放入夹具、状态或报告。

## 配置（当前实际生效字段）

- `mode`: `strict`（默认，永不自动调用模型）或 `standard`（默认 `consolidation.auto=true`，自动收尾）；显式 `consolidation.auto=false` 可关闭自动；
- `stateDir`、`exclude`、`scan`（`maxFiles` 按条目计；`maxIndexFileBytes`、`maxContentBytesPerRun`、`followSymlinks` 仅 false）；
- `brief`: `maxTokens`（默认 1000，最小 64）、`maxTodoItems`、`maxRecentDecisions`；
- `consolidation`: `maxInputTokens`、`maxOutputTokens`（默认 **8192**；已有项目 config 不自动改写）、`maxCallsPerJob`、`temperature`、`model`（null=默认 DSH 路由）、`auto`（standard 默认 true；strict 下无效）、`minIntervalMinutes`（默认 10；会话空闲阈值，也是自动成功后到下次允许自动尝试的最小间隔）、`autoFailureBackoffMinutes`（默认 10）、`autoMaxBackoffMinutes`（默认 240）、`autoMaxRunsPerHour`（默认 6）、`autoMaxTokensPerDay`（默认 200000；0 表示不允许自动调用）；
- `proposals`: `expireDays`、`maxPerClose`；`sop.dir`（默认 `docs/SOP`）；`audit.auto`（预留，未驱动自动审计）。SOP 草案与 close 共用 `consolidation` 的 `model`/`maxInputTokens`/`maxOutputTokens`/`temperature` 预算（默认输出 8192；真实模型调用可能在 2 次尝试内重试）。审计阈值当前为固定值（handoff 14 天、open 问题 >3、stale ≥3、连续失败 ≥2）。

插件行 config 可写 `{ "registryFile": "...", "defaults": { ... } }`；`defaults` 可覆盖默认配置。修改已有项目配置按项目 `config.json` 人工调整；`init` 只显式支持改 mode 与首次 state-dir。

## 安装与回滚

- 发布包：`dsh-project-assistant-0.1.0.tgz`（GitHub Release；包名 `@3201755129/dsh-project-assistant`，`engines.dsh: ^0.3.0-rc.2`）。
- 安装：从 GitHub Release 下载 tarball 后在 Plugins 页面选择该文件，或让 `plugin_manager install_bundle` 指向该 tarball（路径或 URL）。不要手改 profile。
- 修改本地 linked 文件后要真正重载：`plugin_manager set_plugin enabled:false` 再 `enabled:true`（两次 `changed:true`）；**仅 `enabled:true changed:false` 不会重载已加载的 Host 模块**（2026-12-17 实测：需 false→true 后工具表移除/重新出现；client 新代码再刷新页面载入）。
- 回滚：Plugins 禁用/移除 `project-assistant` 行；**不要删除 `<project>/<stateDir>/`**（提案/问题/审计/检查点保留，重装可继续）。本插件不写权威文件，卸载不会丢用户资料。

已在 DSH Desktop `0.3.0-rc.4` / Windows 上实测加载与核心流程；详细验证边界见本节与下方“已知限制”。

## 已知限制（如实）

- **S5 已实现**：`/assistant sop` 显式草案 + 人类批准新建 active SOP、`/assistant sop update` 更新草案与人类批准后备份替换 active SOP、`/assistant audit` 基础确定性审计、`questions/resolve`、Worker 只读 `project_assistant_lookup`、自动 SOP 发现（仅跨会话建议候选）；另有 S3 自动收尾（standard、D-059）。**仍未做**：SOP dry-run/沙箱验证、LLM 深度语义审计、SOP 自动更新草案（自动触发）、问题 resolve 自动转提案、跨项目通用 SOP 库（REQUIREMENTS 列为 P2）。
- **SOP 限制**：草案依赖模型与所提供的摘要/文件地图；缺参数会写 `待确认` 并由静态检查/警告暴露，仍需负责人核对；静态引用检查只验证路径存在，不验证命令可执行或内容正确；`create_sop` 无旧版本可备份，`update_sop` 旧版本只在 state/backups（不自动写 docs/SOP 归档）；更新为整篇替换，无 diff/语义保持校验，模型可能改写未要求变化的细节；敏感扫描是保守模式，不保证全量 DLP。2026-12-17 首轮真实模型冒烟（deepseek-account/deepseek-flash，calls=1，input 1280/output 3193/total 4473 tokens，strict JSON 一次通过，warnings 9 → risk high）并目视 UI 批准新建 active SOP；同日 D-042 轮再次真实 `/assistant sop` 复跑：attempt 1 `LLM_OUTPUT_TRUNCATED`、attempt 2 成功，`job-sop-20261217-030043-d0522c` durationMs=46869>0、calls=2，记录 tokens 只含成功 attempt 的 224/2941/3165（首 attempt usage 当时未入账，随后已补错误携带 usage 的记账并由单测覆盖，未再次付费复验）。本轮真实 `sop update` 冒烟：`deepseek-account/deepseek-flash`，calls=1、durationMs=14226、input 3251/output 4283、总 7534；模型 title 带 ID 前缀导致重复标题的缺陷已修，原始合成提案保留于 `out/update-sop-raw-proposal-before-title-fix.json`。
- 只支持 append-only 的 decisions/handoff（S4）和新建/替换 SOP（S5）；不支持普通文件的 replace/new/update_rule、replace_region；GBK 中文追加/替换会安全失败（见 S4 编码说明）。
- 冲突仅生成问题（不生成带 supersedes 的提案）；启发式可能漏判；模型提示仅在 existingItemId 有效时采用。需要人判断。
- 仅解析已知标题/`D-xx`/复选框/SOP 状态；自由格式可能少提；模型输出 schema 严格，畸形 JSON 直接失败。
- 证据截断/脱敏/丢弃是有损的；截断阈值与敏感规则有限；可能存在漏报，敏感项目不要依赖它做合规脱敏。
- LLM 调用在命令内同步等待；不是后台队列（自有 job 记录/锁已实现，但没有独立后台 UI 任务）。运行期间项目被锁；用户取消会失败且不推进 checkpoint。
- 自动收尾是**进程内 Host 轮询**，不是 OS 调度器或独立后台服务：Desktop 进程不在/关闭时不运行，下次启动补做；运行中的 auto close 可能随进程被杀，依赖检查点/失败退避恢复（无崩溃注入测试）。轮询每 60 秒一次、启动后约 8 秒首轮；每项目每轮最多 1 个 job。空闲判定依赖事件时间与 turn 边界的启发式（长时间无事件的工具执行仍视为 turn 未闭合而跳过；取消/错误后的 turn/end 也视为可整理）。**首轮基线只自动处理启用后的新增量**。`agent/status`/`workspace/session-archived` 真实事件只用于 kick，不保证到达。`strict` 永不自动调用模型；`consolidation.auto=true` 写在 strict 上不会生效（状态里会显示 configuredAuto=true、enabled=false）。
- 自动调度状态/用量每项目独立；`state/auto.json` 损坏会重置调度历史（`auto.state_reset`），不会重置提案/问题/检查点。无并发多进程调度锁（依赖单 Desktop host 进程 + 项目锁）。自动整理没有取消按钮；与手动同锁。
- 真实模型路由/凭据/收费由 DSH 配置决定；本插件不新增密钥、不修改模型选择。
- 自动测试的证据为单元/集成测试与 fake LLM/reader；真实模型的 close 与审批冒烟结果、验证边界见工作区 handoff / `out/`。S4 不保证真实大文件/并发/断电恢复；锁/备份/回读/恢复路径已测，但没有崩溃注入/文件系统故障注入。
- 人侧 UI 已实测：胶囊、模态、批准→stale 安全错误、拒绝快捷原因→成功、空态/关闭、“立即整理”失败/成功/无新证据；侧边栏收件箱按项目分组、拒绝、**inbox 批准成功**（合成项目 handoff applied+备份+回读）、**create_sop 待审卡/高风险确认说明真实键盘输入（typeText）/批准新建 active SOP/新成功文案**（2026-12-17）、**无会话禁用态**、**error 组/`!` badge/数量不完整**；**2026-12-18 自动整理状态面板实机目视**（standard 测试注册：胶囊“自动整理已开启”、模态显示“上次整理 11:43:16（自动 · 成功），覆盖到 seq 26 / 自动用量 本小时 1/6，今日 7771/200000 tokens / 调度心跳”；`out/auto-live-ui-dock.png`、`out/auto-live-ui-modal.png`；注册清理后 13 秒轮询内胶囊消失）。未目测：**折叠 rail**、inbox 内 stale gating、暗色主题、窄屏、超多提案分页、strict 状态面板截图（由单测覆盖文案/字段）、失败/退避的实机 UI。无自绘设置页/插件详情页。当前会话入口只显示当前项目 pending；跨项目请用侧边栏收件箱。
- S1/S2 限制继续有效：大文件/log 无内容 hash；同 stat 隐蔽修改不保证检出；`maxFiles` 按条目；疑似过期仅 handoff mtime；嵌套项目需父级重跑 map；简报为保守估算而非精确 tokenizer；refresh 空闲不唤醒/运行中下一步生效；真实新会话注入验证状态见 handoff。

## 后续切片

S6 插件详情/图标/中文文案/自测/试点评估，以及 S5 余项（深度 LLM 审计、SOP dry-run、SOP 自动更新草案、问题 resolve 自动转提案）尚未实现；跨项目 SOP 库按 REQUIREMENTS 为 P2。自动 SOP 发现目前仅做到“跨会话建议候选”，不要据本 README 宣称会自动起草或自动更新 SOP。自动收尾已实装（standard，D-059），strict 仍仅显式；不要把它表述为可自动审批或跨进程保活。

## 许可证

MIT。
