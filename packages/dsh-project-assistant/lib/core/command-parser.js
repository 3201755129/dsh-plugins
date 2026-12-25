import { AssistantError } from './errors.js'
import { MODES } from './defaults.js'

export const ASSISTANT_HELP = `项目助理（dsh-project-assistant）— 当前已实现命令（S1 + S2 + S3 + S4 + S5）

一次可粘贴多条命令：每行一条，第二行起每行以 /assistant 开头，按顺序逐条执行，例如：
  /assistant init . strict
  /assistant status
整批先做语法检查（任一行语法错误则整批不执行）；某条运行失败仍会继续后面的行，但整批按错误返回。
单条命令的用法见下：

/assistant init [<root>] [strict|standard] [--state-dir <dir>]
    显式注册项目根并生成首版有界文件地图。省略 root 用当前会话目录；省略模式默认 strict。
    示例：/assistant init . standard
          /assistant init D:\\work\\my-project strict --state-dir .dsh-assistant

/assistant status [<root> | --project <projectId>]
    查看是否已初始化、项目/模式、最近索引、关键文件健康、待审/冲突数与限制。
    省略参数时按当前会话目录解析已注册项目。

/assistant map [<root> | --project <projectId>]
    重新盘点已注册项目并刷新文件地图；不移动、不改名、不删除、不创建用户文件。

/assistant brief [refresh] [<root> | --project <projectId>]
    显示最近生成的确定性项目简报（来自 handoff/decisions/todo/生效 SOP；不读 pending）。
    加 refresh：重新读取当前权威材料生成新版；内容 hash 有变化时排入当前会话
    （agent 运行中在下一步边界生效；空闲时不会唤醒，在你下一条消息前生效）。
    新会话由 agent/pre-step 在首个模型请求前自动注入一次；旧简报保留于会话日志。

/assistant close [<root> | --project <projectId>]
    立即对当前会话做一次收尾整理（手动兜底/覆盖自动安排）：读取上次检查点之后的会话增量 → 按预算分块调用
    已配置模型提炼候选 → 严格校验证据/去重/冲突 → 写 pending 提案与待确认问题。
    只写 <stateDir>/ 下的提案/问题/报告/作业/检查点；不修改权威文件、不自动批准。
    失败/取消不推进检查点；partial 时只推进到已完整处理的块；重跑按 dedupeKey 幂等。
    standard 且 consolidation.auto=true（默认）时，Host 调度器会在会话空闲 ≥ minIntervalMinutes
    且有未处理增量时自动做同样的事（触发、执行、审批分层）；strict 永不自动调用模型。
    自动整理首次启用只处理基线之后的新增量，并有每小时次数/每日 token 上限与失败指数退避。

/assistant proposals [pending|approved|applied|rejected|stale|failed|superseded|all] [<root> | --project <projectId>]
    列出提案摘要（默认 pending）：id、类型、目标、风险、证据数、创建时间。
    要明确选择项目可用 <root> 或 --project；status 可写 all。

/assistant show <proposal-id> [--root <root> | --project <projectId>]
    显示一个提案的完整状态、拟追加内容、证据与拒绝/应用信息；不修改任何文件。

/assistant approve <proposal-id> [确认文本] [--root <root> | --project <projectId>]
    仅人类命令：明确批准并尝试应用。读取目标当前哈希，必须等于提案的 baseHash；
    通过后先写备份到 <stateDir>/backups/，再同目录临时文件 + 原子替换目标，
    回读校验新哈希并写 applied 审计/提案/作业；不刷新索引/简报则提示手动 refresh。
    目标被外部改动、过期或不可写时拒绝覆盖：标 stale/failed 并保留原文件。
    高风险或有未决问题的提案需在命令中给出确认文本（或 --confirm）；不支持 replace/new_file。

/assistant reject <proposal-id> <原因> [--root <root> | --project <projectId>]
    仅人类命令：拒绝提案并记录原因/时间/操作人；不修改目标；同 dedupeKey 的后续自动重提被抑制，
    除非出现新的独立证据（届时提案会带 previousRejection）。

/assistant sop <主题> [--project <projectId>]
    显式起草 SOP 草案（会调用已配置模型一次，可能产生费用）：读取生效决定/交接/待办/现有 SOP/
    文件地图，生成结构化草稿与静态检查；只写 pending 的 create_sop 提案（0.1 draft），
    不写 docs/SOP、不生效。负责人用 /assistant approve <id> [确认文本] 批准后才会新建
    docs/SOP/SOP-*.md 并改为 active（旧版本保留在备份/历史；草案缺信息会标“待确认”并要求确认）。

/assistant sop update <SOP-ID> <变更要求> [--project <projectId>]
    显式起草现有 active SOP 的更新草案（会调用已配置模型，可能产生费用）：把完整旧 SOP 与
    变更要求交给模型，生成待审的 update_sop 提案（下一 minor 版本，如 1.0→1.1；只写提案区）。
    不直接改 docs/SOP；负责人 /assistant approve <id> [确认文本] 批准后才会备份旧版、原子替换
    为 active。更新始终按高风险处理，需要确认文本；旧版只保留在 state/backups。

/assistant sop list [<root> | --project <projectId>]
    只读列出 docs/SOP 下的 SOP 状态（active/draft/...）、pending 的 SOP 草案提案与跨会话建议候选；
    不调用模型。跨会话建议仅来自 close（含 standard 自动整理）的 SOP 观察（至少 2 个独立会话），不会自动起草或生效。

/assistant audit [<root> | --project <projectId>]
    基础漂移审计（确定性、只读、不调用模型）：关键文档缺失/空/占位、handoff 过期、pending 过期、
    stale 累积、open 问题过多、坏本地引用、索引/简报过期、连续失败作业等；输出有级别/证据/建议的
    reports/audit-*.md。只报告，不自动修复；P1 语义/LLM 深度审计尚未实现。

/assistant questions [open|resolved|all] [<root> | --project <projectId>]
    只读列出冲突/澄清问题（默认 open），含问题 ID 与摘要。

/assistant resolve <questionId> <裁决/回答> [--project <projectId>]
    仅人类命令：把 open 问题标为 resolved，记录回答/时间/操作人/命令并写审计；
    只改 state/questions.json，不改权威文件（写入 decisions.md 仍需单独人类 approve）。
    open 问题不会自动生成或应用规则。

/assistant help
    显示本帮助。

S1–S5 边界：
- 常规轮次/brief/close 不直接修改权威文件；S4 只有人类显式 /assistant approve 才尝试应用
  pending 提案（哈希→备份→原子写→回读→审计）。/assistant reject 只改提案状态与审计。
- 常规轮次/brief 不调用 LLM。strict：仅人类显式 /assistant close 与 /assistant sop（含 update）才调用已配置模型。
  standard 且 consolidation.auto=true：Host 调度器在会话空闲且检查点之后有增量时自动调用模型做收尾整理
  （后台轮询 + 唤醒/归档事件补扫 + 启动补做）；只生成待审提案/问题，不自动应用。手动“立即整理”始终可用。
  不提供 Worker 审批/写入工具；Worker 无法 approve/reject/apply。
- brief 是派生物，不是新规则；冲突时以权威原文为准；pending 候选/提案不会进入简报。
- S5 已实现：显式 /assistant sop 草案与 sop update 更新草案、create_sop/update_sop 人类审批
  （新建/替换 SOP，同样 baseHash/备份/原子写/回读/审计）、/assistant audit 基础漂移审计、questions/resolve、
  自动 SOP 发现（仅跨会话“建议起草 SOP”候选，不自动建提案/不写 docs/SOP/不进 lookup），
  以及 Worker 唯一只读工具 project_assistant_lookup（只返回生效决定/交接/待办/SOP 与来源；
  不返回 pending/候选/审计秘密；没有 approve/reject/apply 工具）。
- S5 未实现：深度/语义/LLM 审计、SOP dry-run、问题 resolve 自动转提案、SOP 自动更新草案、
  跨项目通用 SOP 库（REQUIREMENTS 列为 P2）。
`

function usage(message) {
  return new AssistantError('USAGE', `${message}\n可用命令：init、status、map、brief、close、proposals、show、approve、reject、sop、audit、questions、resolve、help。`)
}

export const PROPOSAL_STATUSES = Object.freeze(['pending', 'approved', 'applied', 'rejected', 'stale', 'failed', 'superseded'])

/** POSIX-like tokenizer for command arguments; quotes group spaces, backslashes stay literal. */
export function tokenizeAssistantInput(input) {
  const tokens = []
  let current = ''
  let quote = null
  let active = false
  const text = String(input ?? '')
  for (let i = 0; i < text.length; i++) {
    const character = text[i]
    if (quote !== null) {
      if (character === quote) quote = null
      else current += character
      active = true
    } else if (character === '"' || character === "'") {
      quote = character
      active = true
    } else if (/\s/.test(character)) {
      if (active || current !== '') {
        tokens.push(current)
        current = ''
        active = false
      }
    } else {
      current += character
      active = true
    }
  }
  if (quote !== null) throw usage('引号没有闭合。')
  if (active || current !== '') tokens.push(current)
  return tokens
}

const ASSISTANT_COMMAND_LINE = /^[ \t]*\/assistant(?=$|[ \t])/u

function scanQuoteState(line, quote) {
  let active = quote
  for (const character of line) {
    if (active === null) {
      if (character === '"' || character === "'") active = character
    } else if (character === active) {
      active = null
    }
  }
  return active
}

/**
 * Split rawInput into one input per `/assistant` command. DSH passes all bytes
 * after the first `/assistant` verbatim, including newlines, so a pasted block
 * such as ` init . strict\r\n/assistant status` arrives as one rawInput. Only
 * a line beginning with `/assistant` while outside quotes starts a new
 * command; ordinary newlines inside a command's text stay unchanged.
 */
export function splitAssistantCommands(rawInput) {
  const text = String(rawInput ?? '')
  const lines = text.split(/\r\n|\r|\n/)
  const parts = []
  let current = ''
  let started = false
  let quote = null
  let foundCommandLine = false
  for (const line of lines) {
    if (quote === null) {
      const match = ASSISTANT_COMMAND_LINE.exec(line)
      if (match !== null) {
        foundCommandLine = true
        if (started) parts.push(current)
        current = line.slice(match[0].length)
        started = true
        quote = scanQuoteState(current, null)
        continue
      }
    }
    if (!started) {
      started = true
      current = line
    } else {
      current += `\n${line}`
    }
    quote = scanQuoteState(line, quote)
  }
  if (started) parts.push(current)
  return foundCommandLine ? parts : [text]
}

function parseFlags(tokens, allowed) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.startsWith('--') && token.length > 2) {
      const eq = token.indexOf('=')
      const key = eq >= 0 ? token.slice(2, eq) : token.slice(2)
      if (!allowed.includes(key)) throw usage(`未知选项 --${key}。`)
      let value
      if (eq >= 0) value = token.slice(eq + 1)
      else {
        value = tokens[i + 1]
        if (value === undefined || value.startsWith('--')) throw usage(`选项 --${key} 需要一个值。`)
        i += 1
      }
      if (Object.hasOwn(flags, key)) throw usage(`选项 --${key} 重复出现。`)
      if (value === '') throw usage(`选项 --${key} 的值不能为空。`)
      flags[key] = value
    } else {
      positionals.push(token)
    }
  }
  return { positionals, flags }
}

function normalizeMode(value) {
  if (value === undefined || value === null) return null
  if (!MODES.includes(value)) throw usage(`模式只能是 ${MODES.join(' 或 ')}，收到 ${JSON.stringify(value)}。`)
  return value
}

/**
 * Parse rawInput after `/assistant`. Throws AssistantError(USAGE) on invalid
 * syntax; returns a plain command descriptor otherwise.
 */
export function parseAssistantInput(rawInput) {
  const tokens = tokenizeAssistantInput(rawInput)
  if (tokens.length === 0) return { name: 'help' }
  const sub = tokens[0].toLowerCase()
  const rest = tokens.slice(1)

  if (['help', '-h', '--help'].includes(sub)) {
    if (rest.length > 0) throw usage('help 不接受附加参数。')
    return { name: 'help' }
  }

  if (sub === 'init') {
    const { positionals, flags } = parseFlags(rest, ['mode', 'state-dir'])
    if (positionals.length > 2) throw usage('init 参数过多；用法：init [<root>] [strict|standard] [--state-dir <dir>]。')
    if (positionals.length === 2 && flags.mode !== undefined) {
      throw usage('模式不能同时用位置参数和 --mode 指定。')
    }
    const mode = normalizeMode(flags.mode ?? positionals[1] ?? null)
    if (positionals.length === 2 && positionals[1] !== undefined && mode === null) {
      throw usage('第二个位置参数必须是 strict 或 standard。')
    }
    return {
      name: 'init',
      root: positionals[0] ?? null,
      mode,
      stateDir: flags['state-dir'] ?? null,
    }
  }

  if (sub === 'status' || sub === 'map' || sub === 'close' || sub === 'audit') {
    const { positionals, flags } = parseFlags(rest, ['project'])
    if (positionals.length > 1) throw usage(`${sub} 最多接受一个 <root> 选择器，或使用 --project <projectId>。`)
    if (positionals.length > 0 && flags.project !== undefined) {
      throw usage(`${sub} 不能同时给出 <root> 和 --project。`)
    }
    const selector = flags.project ?? positionals[0] ?? null
    return { name: sub, selector }
  }

  if (sub === 'brief') {
    const { positionals, flags } = parseFlags(rest, ['project'])
    const refresh = positionals[0]?.toLowerCase() === 'refresh'
    const selectorTokens = refresh ? positionals.slice(1) : positionals
    if (selectorTokens.length > 1) throw usage('brief 最多接受一个 <root> 选择器，或使用 --project <projectId>。')
    if (selectorTokens.length > 0 && flags.project !== undefined) {
      throw usage('brief 不能同时给出 <root> 和 --project。')
    }
    return {
      name: 'brief',
      refresh,
      selector: flags.project ?? selectorTokens[0] ?? null,
    }
  }

  if (sub === 'proposals') {
    const { positionals, flags } = parseFlags(rest, ['project'])
    let status = 'pending'
    let selectorTokens = positionals
    if (positionals.length > 0 && (positionals[0].toLowerCase() === 'all' || PROPOSAL_STATUSES.includes(positionals[0].toLowerCase()))) {
      status = positionals[0].toLowerCase()
      selectorTokens = positionals.slice(1)
    }
    if (selectorTokens.length > 1) throw usage('proposals 最多接受一个 <root> 选择器，或使用 --project <projectId>。')
    if (selectorTokens.length > 0 && flags.project !== undefined) throw usage('proposals 不能同时给出 <root> 和 --project。')
    return { name: 'proposals', status, selector: flags.project ?? selectorTokens[0] ?? null }
  }

  if (sub === 'show' || sub === 'approve' || sub === 'reject') {
    const allowed = sub === 'approve' ? ['project', 'root', 'confirm'] : sub === 'reject' ? ['project', 'root', 'reason'] : ['project', 'root']
    const { positionals, flags } = parseFlags(rest, allowed)
    if (positionals.length === 0) throw usage(`${sub} 需要 <proposal-id>。`)
    const proposalId = positionals[0]
    if (proposalId.startsWith('-') || proposalId === '') throw usage(`${sub} 需要有效的 <proposal-id>。`)
    if (flags.project !== undefined && flags.root !== undefined) throw usage(`${sub} 不能同时给出 --root 和 --project。`)
    const selector = flags.project ?? flags.root ?? null
    const extraText = positionals.slice(1).join(' ').trim()
    if (sub === 'show') {
      if (extraText !== '') throw usage('show 只接受 <proposal-id> 以及可选的 --root/--project；确认文本请省略。')
      return { name: 'show', proposalId, selector }
    }
    if (sub === 'approve') {
      if (flags.confirm !== undefined && extraText !== '') throw usage('approve 的确认文本只能写一次（位置文本或 --confirm）。')
      return { name: 'approve', proposalId, confirmText: flags.confirm ?? (extraText !== '' ? extraText : null), selector }
    }
    if (flags.reason !== undefined && extraText !== '') throw usage('reject 的原因只能写一次（位置文本或 --reason）。')
    const reason = flags.reason ?? (extraText !== '' ? extraText : null)
    if (reason === null || reason.trim() === '') throw usage('reject 必须给出拒绝原因。')
    return { name: 'reject', proposalId, reason, selector }
  }

  if (sub === 'sop') {
    const { positionals, flags } = parseFlags(rest, ['project'])
    if (positionals.length === 0) throw usage('sop 需要一个主题；用法：/assistant sop <主题> [--project <id>]，或 /assistant sop list。')
    if (positionals[0].toLowerCase() === 'list') {
      if (positionals.length > 2) throw usage('sop list 最多接受一个 <root> 选择器，或使用 --project <projectId>。')
      if (positionals.length === 2 && flags.project !== undefined) throw usage('sop list 不能同时给出 <root> 和 --project。')
      return { name: 'sop', action: 'list', selector: flags.project ?? positionals[1] ?? null }
    }
    if (positionals[0].toLowerCase() === 'update') {
      if (positionals.length < 3) throw usage('sop update 需要 <SOP-ID> 和 <变更要求>；用法：/assistant sop update <SOP-ID> <变更要求> [--project <id>]。')
      const sopId = positionals[1]
      if (!/^SOP-[A-Za-z0-9_-]+$/i.test(sopId)) throw usage('sop update 的 <SOP-ID> 必须形如 SOP-<编号>。')
      const changeRequest = positionals.slice(2).join(' ').trim()
      const length = Array.from(changeRequest).length
      if (length < 2 || length > 1000) throw usage('sop update 的变更要求需要 2–1000 个字符。')
      return { name: 'sop', action: 'update', sopId: sopId.toUpperCase(), changeRequest, selector: flags.project ?? null }
    }
    const topic = positionals.join(' ').trim()
    if (Array.from(topic).length < 2) throw usage('sop 主题至少需要 2 个字符。')
    return { name: 'sop', action: 'draft', topic, selector: flags.project ?? null }
  }

  if (sub === 'questions' || sub === 'question') {
    const { positionals, flags } = parseFlags(rest, ['project'])
    let status = 'open'
    let selectorTokens = positionals
    if (positionals.length > 0 && ['open', 'resolved', 'dismissed', 'all'].includes(positionals[0].toLowerCase())) {
      status = positionals[0].toLowerCase()
      selectorTokens = positionals.slice(1)
    }
    if (selectorTokens.length > 1) throw usage('questions 最多接受一个 <root> 选择器，或使用 --project <projectId>。')
    if (selectorTokens.length > 0 && flags.project !== undefined) throw usage('questions 不能同时给出 <root> 和 --project。')
    return { name: 'questions', status, selector: flags.project ?? selectorTokens[0] ?? null }
  }

  if (sub === 'resolve') {
    const { positionals, flags } = parseFlags(rest, ['project'])
    if (positionals.length < 2) throw usage('resolve 需要 <questionId> 和 <裁决/回答>。')
    const questionId = positionals[0]
    if (questionId.startsWith('-') || questionId === '') throw usage('resolve 需要有效的 <questionId>。')
    const resolution = positionals.slice(1).join(' ').trim()
    if (resolution === '') throw usage('resolve 必须给出一句明确的裁决/回答。')
    return { name: 'resolve', questionId, resolution, selector: flags.project ?? null }
  }

  throw usage(`未知子命令 ${JSON.stringify(tokens[0])}。`)
}

/**
 * Parse every command in a possibly multi-line `/assistant` submission.
 * Syntax is validated for the whole batch before AssistantService executes
 * any of it. A single-command input produces exactly the same descriptor as
 * parseAssistantInput().
 */
export function parseAssistantCommands(rawInput) {
  return splitAssistantCommands(rawInput).map((part) => parseAssistantInput(part))
}
