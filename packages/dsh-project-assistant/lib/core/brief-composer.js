/**
 * Deterministic project-brief composition for S2.
 *
 * Input is only the parsed canonical material (handoff/decisions/todo/active
 * SOPs) plus the open-question count. Pending proposals, candidate memory,
 * model output and arbitrary project files are never inputs. The brief is a
 * derived pointer: authoritative files remain the rules.
 */
import { sha256 } from './project-fs.js'
import { cleanInlineMarkdown, truncateText } from './canonical-parser.js'

export const BRIEF_SCHEMA_VERSION = 1
export const BRIEF_SOURCE_KIND = 'project-assistant-brief'
export const BRIEF_TOKEN_ESTIMATOR = 'conservative-cjk-v1'
export const BRIEF_MIN_TOKENS = 64

const MAX_STATUS_ITEMS = 4
const MAX_NEXT_ITEMS = 2
const MAX_BLOCKER_ITEMS = 3
const MAX_ACTIVE_SOPS = 5

/** Conservative token estimate: CJK/full-width = 1, other code points ≈ 0.34. */
export function estimateTokens(text) {
  let units = 0
  for (const character of String(text ?? '')) {
    const codePoint = character.codePointAt(0)
    if (codePoint > 0xffff) units += 2
    else if (
      (codePoint >= 0x3400 && codePoint <= 0x4dbf)
      || (codePoint >= 0x4e00 && codePoint <= 0x9fff)
      || (codePoint >= 0xf900 && codePoint <= 0xfaff)
      || (codePoint >= 0x3040 && codePoint <= 0x30ff)
      || (codePoint >= 0xac00 && codePoint <= 0xd7af)
      || (codePoint >= 0x3000 && codePoint <= 0x303f)
      || (codePoint >= 0xff00 && codePoint <= 0xffef)
    ) units += 1
    else units += 0.34
  }
  return Math.ceil(units)
}

function clampBudget(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 1000
  return Math.max(1, Math.floor(number))
}

function briefHashFor(text) {
  // Exclude the volatile generation-time line from the identity. Two refresh
  // runs over unchanged sources therefore have the same briefHash and do not
  // produce a duplicate injection.
  const stable = text.split('\n').filter((line) => !line.startsWith('生成时间：')).join('\n')
  return sha256(stable)
}

function makeResult({
  project, config, generatedAt, text, sections, canonical, omittedItems, truncatedItems, empty, maxTokens,
}) {
  const briefHash = briefHashFor(text)
  const sources = (canonical.sources ?? []).map((source) => ({
    path: source.path,
    kind: source.kind,
    sha256: source.sha256,
    bytes: source.bytes,
    mtime: source.mtime,
  }))
  return {
    schemaVersion: BRIEF_SCHEMA_VERSION,
    briefId: `brief-${briefHash.slice(7, 19)}`,
    briefHash,
    generatedAt,
    projectId: project.projectId,
    projectName: project.name ?? '未命名项目',
    mode: config.mode,
    tokenEstimate: estimateTokens(text),
    tokenEstimator: BRIEF_TOKEN_ESTIMATOR,
    maxTokens,
    text,
    sections,
    sources,
    missingSources: [...(canonical.missingSources ?? [])],
    sourceErrors: [...(canonical.sourceErrors ?? [])],
    questionsCount: canonical.questionsCount ?? 0,
    empty: Boolean(empty),
    omitted: omittedItems > 0 || truncatedItems > 0,
    omittedItems,
    truncatedItems,
    stats: {
      includedSections: sections.length,
      includedItems: sections.reduce((sum, section) => sum + section.items.length, 0),
      omittedItems,
      truncatedItems,
      sources: sources.length,
    },
  }
}

function compactNotice(project, generatedAt, stateDir, maxTokens) {
  let text = [
    '[项目简报]',
    `项目：${project.name ?? '未命名项目'}`,
    `生成时间：${generatedAt}`,
    `简报超出预算；请查阅 ${stateDir}/reports/brief.md 与权威原文。`,
    '[/项目简报]',
  ].join('\n')
  if (estimateTokens(text) <= maxTokens) return text
  let chars = Array.from(text)
  while (chars.length > 1 && estimateTokens(`${chars.join('')}…`) > maxTokens) chars.pop()
  return `${chars.join('')}…`
}

function decisionLine(item) {
  const statement = cleanInlineMarkdown(item.statement ?? '')
  const title = cleanInlineMarkdown(item.title ?? '')
  const base = statement || title
  if (base === '') return ''
  const titlePrefix = title && !base.startsWith(title) && !base.includes(title) ? `${title}：` : ''
  const idPrefix = item.id ? `${item.id} ` : ''
  return truncateText(`${idPrefix}${titlePrefix}${base}`)
}

/** Build all candidate sections in display order before budget trimming. */
function desiredSections(canonical, config) {
  const handoff = canonical.handoff ?? {}
  const decisions = canonical.decisions?.items ?? []
  const todo = canonical.todo?.incomplete ?? []
  const maxTodos = Math.max(0, Number(config?.brief?.maxTodoItems ?? 5))
  const maxDecisions = Math.max(0, Number(config?.brief?.maxRecentDecisions ?? 5))
  const clean = (items, limit) => (items ?? []).slice(0, limit)
    .map((item) => cleanInlineMarkdown(item.text ?? item))
    .filter((value) => value !== '')
    .map((value) => truncateText(value))

  const sections = []
  const status = clean(handoff.statusItems, MAX_STATUS_ITEMS)
  if (status.length > 0) sections.push({ key: 'status', title: '当前状态', items: status })
  const next = clean(handoff.nextItems, MAX_NEXT_ITEMS)
  if (next.length > 0) sections.push({ key: 'next', title: '下一步', items: next })
  const blockers = clean(handoff.blockerItems, MAX_BLOCKER_ITEMS)
  if (blockers.length > 0) sections.push({ key: 'blockers', title: '阻塞与注意事项', items: blockers })
  const todos = clean(todo, maxTodos)
  if (todos.length > 0) sections.push({ key: 'todos', title: '待办（未完成）', items: todos })
  const active = decisions.filter((item) => item.active)
  const recent = maxDecisions === 0 ? [] : active.slice(-maxDecisions)
  const decisionLines = recent.map(decisionLine).filter((value) => value !== '')
  if (decisionLines.length > 0) sections.push({ key: 'decisions', title: '适用口径（最近生效决定）', items: decisionLines })
  const sopLines = (canonical.activeSops ?? []).slice(0, MAX_ACTIVE_SOPS).map((sop) => truncateText(`${sop.title}（${sop.path}）`))
  if (sopLines.length > 0) sections.push({ key: 'sops', title: '生效 SOP（按路径查阅）', items: sopLines })
  return sections
}

/**
 * Compose a deterministic brief. The returned `text` always respects
 * `config.brief.maxTokens` (unless the configured budget is below the compact
 * fallback's minimum, which defaults validation prevents).
 */
export function composeBrief({ project, config, canonical, now = new Date() }) {
  const generatedAt = now.toISOString()
  const stateDir = config.stateDir ?? '.dsh-assistant'
  const maxTokens = clampBudget(config?.brief?.maxTokens ?? 1000)
  const projectName = project.name ?? '未命名项目'
  const projectIdShort = String(project.projectId ?? '').slice(0, 8)
  const projectLabel = projectIdShort === '' ? projectName : `${projectName}（${projectIdShort}）`
  const empty = !canonical.hasUsableContent

  if (empty) {
    const missing = [...(canonical.missingSources ?? [])]
    const lines = [
      '[项目简报]',
      `项目：${projectLabel}`,
      `生成时间：${generatedAt}`,
      '项目档案尚未建立：未找到可用的 handoff.md / decisions.md / todo.md 内容。',
    ]
    if (missing.length > 0) lines.push(`缺失或不可用：${missing.join('、')}`)
    lines.push('请负责人补充权威材料后运行 /assistant brief refresh；本提示不是项目状态。')
    lines.push('[/项目简报]')
    let text = lines.join('\n')
    let omittedItems = 0
    let truncatedItems = 0
    if (estimateTokens(text) > maxTokens) {
      text = compactNotice(project, generatedAt, stateDir, maxTokens)
      omittedItems = 1
    }
    return makeResult({
      project, config, generatedAt, text, sections: [], canonical, omittedItems, truncatedItems, empty: true, maxTokens,
    })
  }

  const allSections = desiredSections(canonical, config)
  const sourceTags = (canonical.sources ?? []).slice(0, 8).map((source) => `${source.path}@${source.sha256.slice(7, 15)}`)
  const moreSources = (canonical.sources ?? []).length > 8 ? ` 等 ${canonical.sources.length} 个` : ''
  const sourceLine = `来源：${sourceTags.length > 0 ? `${sourceTags.join('、')}${moreSources}` : '无'}`
  const conflictLine = `待确认冲突：${canonical.questionsCount ?? 0} 个（只报数量，不把冲突内容当指令）`
  const reportLine = `完整简报：${stateDir}/reports/brief.md`
  const footer = '[/项目简报]'
  const suffixText = `\n${[conflictLine, sourceLine, reportLine, footer].join('\n')}`
  const markerText = `\n（已截断；完整内容见 ${stateDir}/reports/brief.md 与权威原文）`
  const headerLines = [
    '[项目简报]',
    `项目：${projectLabel}`,
  ]
  if (canonical.handoff?.stage) headerLines.push(`阶段：${truncateText(cleanInlineMarkdown(canonical.handoff.stage), 120)}`)
  headerLines.push(`生成时间：${generatedAt}`)
  headerLines.push('说明：以下内容由项目助理从权威材料确定性整理，不是新规则；冲突时以权威原文为准。规则见 AGENTS.md（不重复粘贴）。')
  const missing = [...(canonical.missingSources ?? [])]
  if (missing.length > 0) headerLines.push(`注意：缺少权威文件：${missing.join('、')}（不编造缺失内容）`)
  const headerText = `${headerLines.join('\n')}\n`

  const mandatory = estimateTokens(headerText + suffixText + markerText)
  if (mandatory > maxTokens) {
    const text = compactNotice(project, generatedAt, stateDir, maxTokens)
    return makeResult({
      project, config, generatedAt, text, sections: [], canonical, omittedItems: 1, truncatedItems: 0, empty: false, maxTokens,
    })
  }

  let body = ''
  const included = []
  let omittedItems = 0
  let truncatedItems = 0
  let stop = false
  for (let sectionIndex = 0; sectionIndex < allSections.length; sectionIndex++) {
    const section = allSections[sectionIndex]
    if (section.items.length === 0) continue
    let sectionBlock = ''
    const acceptedItems = []
    for (let itemIndex = 0; itemIndex < section.items.length; itemIndex++) {
      const fullItem = section.items[itemIndex]
      const display = truncateText(fullItem)
      const candidateSection = sectionBlock === ''
        ? `${section.title}\n- ${display}`
        : `${sectionBlock}\n- ${display}`
      const candidateBody = body === '' ? candidateSection : `${body}\n\n${candidateSection}`
      if (estimateTokens(headerText + candidateBody + suffixText + markerText) <= maxTokens) {
        if (display !== fullItem) truncatedItems += 1
        sectionBlock = candidateSection
        acceptedItems.push(display)
      } else {
        stop = true
        omittedItems += section.items.length - itemIndex
        break
      }
    }
    if (sectionBlock !== '') {
      body = body === '' ? sectionBlock : `${body}\n\n${sectionBlock}`
      included.push({ key: section.key, title: section.title, items: acceptedItems })
    }
    if (stop) {
      for (let rest = sectionIndex + 1; rest < allSections.length; rest++) omittedItems += allSections[rest].items.length
      break
    }
  }

  const truncated = omittedItems > 0 || truncatedItems > 0
  let text = `${headerText}${body}${truncated ? markerText : ''}${suffixText}`
  if (estimateTokens(text) > maxTokens) {
    // Defensive guard for unusual configs/estimator boundaries; never return
    // an over-budget message to the injector.
    text = compactNotice(project, generatedAt, stateDir, maxTokens)
    return makeResult({
      project, config, generatedAt, text, sections: [], canonical, omittedItems: omittedItems + 1, truncatedItems, empty: false, maxTokens,
    })
  }
  return makeResult({
    project, config, generatedAt, text, sections: included, canonical, omittedItems, truncatedItems, empty: false, maxTokens,
  })
}

/** Human-readable report paired with state/brief.json. */
export function renderBriefReport(brief) {
  const lines = []
  lines.push(`# 项目简报报告：${brief.projectName}`)
  lines.push('')
  lines.push('> 本报告是项目助理从权威材料确定性组装的派生物，不是规则来源；冲突时以权威原文为准。')
  lines.push('')
  lines.push(`- 生成时间：${brief.generatedAt}`)
  lines.push(`- briefHash：${mdCode(brief.briefHash)}`)
  lines.push(`- 预算：${brief.tokenEstimate} / ${brief.maxTokens} tokens（估算器 ${brief.tokenEstimator}）`)
  lines.push(`- 状态：${brief.empty ? '尚未建立项目档案' : '正常'}；截断：${brief.omitted ? '是' : '否'}（省略 ${brief.omittedItems} 项，单项截断 ${brief.truncatedItems} 项）`)
  lines.push(`- 未解冲突：${brief.questionsCount} 个（只计数量，不写入冲突内容）`)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push(brief.text)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 来源')
  lines.push('')
  if (brief.sources.length === 0) {
    lines.push('无可用来源（未找到 handoff.md / decisions.md / todo.md 或全部不可用）。')
  } else {
    lines.push('| 路径 | 类别 | 大小 | 修改时间（UTC） | SHA-256 |')
    lines.push('|---|---|---|---|---|')
    for (const source of brief.sources) {
      lines.push(`| ${mdCode(source.path)} | ${source.kind} | ${source.bytes} B | ${source.mtime} | ${mdCode(source.sha256)} |`)
    }
  }
  if (brief.missingSources.length > 0) lines.push('')
  if (brief.missingSources.length > 0) lines.push(`- 缺失：${brief.missingSources.map(mdCode).join('、')}`)
  if (brief.sourceErrors.length > 0) lines.push(`- 不可读/超限：${brief.sourceErrors.map((item) => `${mdCode(item.path)}（${item.reason}）`).join('、')}`)
  lines.push('')
  lines.push('> 本切片不调用 LLM；不接受 pending 候选、提案内容或模型推断作为简报输入。')
  lines.push('')
  return `${lines.join('\n')}\n`
}

function mdCode(value) {
  return `\`${String(value ?? '').replaceAll('`', "'")}\``
}
