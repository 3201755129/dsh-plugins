/**
 * S5 SOP templates, deterministic rendering, static checks and activation.
 *
 * A draft always lives in the proposal area with `版本：0.1（draft）` and
 * `状态：draft`. Only the human approve path may write it under sop.dir and
 * transform the status line to active. Missing facts must be rendered as
 * `待确认`, never invented commands or thresholds.
 */
import { AssistantError } from './errors.js'
import { detectSensitive } from './sensitive.js'

export const SOP_REQUIRED_SECTIONS = Object.freeze([
  '目的与范围',
  '输入与前置条件',
  '使用的工具、脚本与权威口径',
  '步骤',
  '失败分支与升级',
  '验收证据与完成标准',
  '常见坑',
  '来源与变更记录',
])
export const SOP_DRAFT_STATUS = 'draft'
export const SOP_ACTIVE_STATUS = 'active（负责人批准生效）'
const MAX_SOP_MARKDOWN_CHARS = 60000
const MAX_SOP_FIELD_CHARS = 2000
const MAX_SOP_LIST_ITEMS = 20

/** Parse the leading major.minor of an SOP version such as `1.0（active）`. */
export function parseSopVersion(value) {
  const match = /^\s*v?(\d+)\.(\d+)/i.exec(String(value ?? ''))
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]) }
}

/** Next minor version for an update draft; unparseable versions fail closed. */
export function nextSopVersion(value) {
  const parsed = parseSopVersion(value)
  if (!parsed) return null
  return `${parsed.major}.${parsed.minor + 1}`
}

export function normalizeSopVersion(value) {
  const parsed = parseSopVersion(value)
  return parsed ? `${parsed.major}.${parsed.minor}` : null
}

function text(value, fallback = '待确认', max = MAX_SOP_FIELD_CHARS) {
  // Scalar fields become single Markdown lines. This prevents model-provided
  // newlines from injecting extra metadata lines or headings into the draft.
  const flat = String(value ?? '').replace(/\r\n?|\n|\u2028|\u2029/g, ' ').trim()
  if (flat === '') return fallback
  return Array.from(flat).slice(0, max).join('')
}

function list(value) {
  if (!Array.isArray(value)) return []
  return value.map((item) => text(item, '', 800)).filter((item) => item !== '').slice(0, MAX_SOP_LIST_ITEMS)
}

function objectList(value, map) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const mapped = map(item)
    if (mapped !== null) out.push(mapped)
    if (out.length >= MAX_SOP_LIST_ITEMS) break
  }
  return out
}

function stripSopIdPrefix(value) {
  return String(value ?? '').replace(/^\s*SOP-[A-Za-z0-9_-]+\s*[：:]\s*/i, '').trim()
}

/**
 * Normalize model-provided fields into the bounded shape used by the
 * deterministic renderer. This never invents a command, path or threshold.
 */
export function normalizeSopFields(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    // Models often echo the old heading (`SOP-xxx：name`); strip only the
    // leading ID prefix so the deterministic `# <id>：<title>` never doubles.
    title: text(stripSopIdPrefix(input.title), '待确认', 160),
    purpose: text(input.purpose, '待确认'),
    scope: text(input.scope, '待确认'),
    notApplicable: text(input.notApplicable ?? input.not_applicable, '待确认'),
    inputs: list(input.inputs),
    prerequisites: list(input.prerequisites),
    tools: objectList(input.tools, (item) => {
      const name = text(item.name, '待确认', 160)
      const path = text(item.path, '', 300)
      const purpose = text(item.purpose, '', 300)
      return { name, path, purpose }
    }),
    steps: objectList(input.steps, (item) => {
      const action = text(item.action, '待确认', 600)
      const command = text(item.command, '待确认', 1000)
      const expected = text(item.expected, '待确认', 600)
      const checkpoint = text(item.checkpoint, '待确认', 600)
      return { action, command, expected, checkpoint }
    }),
    failureBranches: objectList(input.failureBranches ?? input.failure_branches, (item) => ({
      when: text(item.when, '待确认', 600),
      action: text(item.action, '待确认', 800),
    })),
    escalation: list(input.escalation),
    acceptance: list(input.acceptance),
    pitfalls: list(input.pitfalls),
    sources: objectList(input.sources, (item) => ({
      path: text(item.path, '', 300),
      note: text(item.note, '', 300),
    })),
    unresolved: list(input.unresolved),
  }
}

/** Deterministic Markdown template. Unknown facts are rendered as 待确认. */
export function buildSopMarkdown({
  id, topic, owner = '项目负责人', fields: rawFields, now = new Date(),
  version = '0.1', previousVersion = null,
}) {
  const fields = normalizeSopFields(rawFields)
  const draftVersion = normalizeSopVersion(version)
  if (draftVersion === null) throw new AssistantError('SOP_VERSION_INVALID', `SOP 版本无效：${String(version)}。`)
  const previous = previousVersion === null || previousVersion === undefined ? null : normalizeSopVersion(previousVersion)
  if (previousVersion !== null && previousVersion !== undefined && previous === null) {
    throw new AssistantError('SOP_VERSION_INVALID', `旧 SOP 版本无效：${String(previousVersion)}。`)
  }
  const lines = []
  lines.push(`# ${id}：${fields.title === '待确认' ? text(topic, '待确认', 160) : fields.title}`)
  lines.push('')
  lines.push(`- 版本：${draftVersion}（draft）`)
  lines.push('- 状态：draft')
  lines.push(`- 负责人：${text(owner, '待确认', 120)}`)
  lines.push('- 生效日期：待批准')
  lines.push(`- 来源主题：${text(topic, '待确认', 200)}`)
  lines.push(`- 草案生成时间：${now.toISOString()}`)
  if (previous !== null) lines.push(`- 替代版本：${previous}（active；批准后备份旧版，新版生效）`)
  lines.push('')
  lines.push('## 目的与范围')
  lines.push('')
  lines.push('### 何时适用')
  lines.push(text(fields.scope))
  lines.push('')
  lines.push('### 何时不适用')
  lines.push(text(fields.notApplicable))
  lines.push('')
  lines.push(text(fields.purpose))
  lines.push('')
  lines.push('## 输入与前置条件')
  lines.push('')
  if (fields.inputs.length === 0 && fields.prerequisites.length === 0) lines.push('- 待确认')
  for (const item of fields.inputs) lines.push(`- 输入：${item}`)
  for (const item of fields.prerequisites) lines.push(`- 前置：${item}`)
  lines.push('')
  lines.push('## 使用的工具、脚本与权威口径')
  lines.push('')
  if (fields.tools.length === 0) lines.push('- 待确认')
  for (const tool of fields.tools) {
    const where = tool.path !== '' ? `\`${tool.path}\`` : '路径待确认'
    lines.push(`- ${tool.name}：${where}${tool.purpose !== '' ? `（${tool.purpose}）` : ''}`)
  }
  if (fields.sources.length > 0) {
    lines.push('')
    lines.push('权威口径/来源：')
    for (const source of fields.sources) lines.push(`- ${source.path !== '' ? `\`${source.path}\`` : '路径待确认'}${source.note !== '' ? `：${source.note}` : ''}`)
  }
  lines.push('')
  lines.push('## 步骤（动作 → 预期结果 → 检查点）')
  lines.push('')
  if (fields.steps.length === 0) lines.push('1. **动作**：待确认')
  fields.steps.forEach((step, index) => {
    lines.push(`${index + 1}. **动作**：${step.action}`)
    lines.push(`   - 命令/操作：${step.command}`)
    lines.push(`   - 预期结果：${step.expected}`)
    lines.push(`   - 检查点：${step.checkpoint}`)
  })
  lines.push('')
  lines.push('## 失败分支与升级')
  lines.push('')
  if (fields.failureBranches.length === 0 && fields.escalation.length === 0) lines.push('- 待确认')
  for (const branch of fields.failureBranches) lines.push(`- 当 ${branch.when}：${branch.action}`)
  for (const item of fields.escalation) lines.push(`- 升级/停止条件：${item}`)
  lines.push('')
  lines.push('## 验收证据与完成标准')
  lines.push('')
  if (fields.acceptance.length === 0) lines.push('- 待确认')
  for (const item of fields.acceptance) lines.push(`- ${item}`)
  lines.push('')
  lines.push('## 常见坑')
  lines.push('')
  if (fields.pitfalls.length === 0) lines.push('- 待确认')
  for (const item of fields.pitfalls) lines.push(`- ${item}`)
  lines.push('')
  lines.push('## 待核对事项（批准前请核对）')
  lines.push('')
  if (fields.unresolved.length === 0) lines.push('- 无（仍请负责人核对静态检查结果）')
  for (const item of fields.unresolved) lines.push(`- ${item}`)
  lines.push('')
  lines.push('## 来源与变更记录')
  lines.push('')
  if (previous !== null) {
    lines.push(`- 更新草案：${now.toISOString()} 由 \`/assistant sop update\` 基于版本 ${previous} 生成，拟升为版本 ${draftVersion}（draft；未生效）。`)
  } else {
    lines.push(`- 草案：${now.toISOString()} 由 \`/assistant sop\` 生成（版本 ${draftVersion} / draft；未生效）。`)
  }
  if (fields.sources.length === 0) lines.push('- 来源：待确认（模型未提供可验证的权威来源）。')
  else for (const source of fields.sources) lines.push(`- 来源：\`${source.path || '待确认'}\`${source.note !== '' ? `（${source.note}）` : ''}`)
  lines.push('- 批准后：负责人批准并将状态改为 active；生效版本以 docs/SOP 下的权威文件为准。')
  lines.push('')
  const markdown = `${lines.join('\n')}\n`
  if (Array.from(markdown).length > MAX_SOP_MARKDOWN_CHARS) {
    throw new AssistantError('SOP_DRAFT_TOO_LARGE', `SOP 草案超过 ${MAX_SOP_MARKDOWN_CHARS} 字符上限；未写入提案。`)
  }
  return markdown
}

/**
 * Deterministic static checks. Errors block draft creation; warnings become
 * proposal questions/risk and require explicit confirmation at approval.
 */
export function validateSopDraft({
  markdown, fields: rawFields, fs, config, expectedId = null, expectedVersion = '0.1',
}) {
  const errors = []
  const warnings = []
  const references = []
  const value = String(markdown ?? '')
  const headings = []
  for (const line of value.split(/\r?\n/)) {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (match) headings.push(match[1].trim())
  }
  for (const section of SOP_REQUIRED_SECTIONS) {
    if (!headings.some((heading) => heading.includes(section))) errors.push(`模板缺少必需章节：${section}`)
  }
  if (!headings.some((heading) => heading.includes('何时适用')) || !headings.some((heading) => heading.includes('何时不适用'))) {
    errors.push('模板缺少适用/不适用条件小节。')
  }
  const headingMatch = /^#\s+(SOP-[A-Za-z0-9_-]+)[：:]/.exec(value)
  if (!headingMatch) errors.push('标题必须是 # SOP-<编号>：<名称> 形式。')
  else if (expectedId && headingMatch[1].toUpperCase() !== String(expectedId).toUpperCase()) {
    errors.push(`草案标题编号 ${headingMatch[1]} 与预期 SOP 编号 ${expectedId} 不一致。`)
  }
  if (!/^\s*[-*]?\s*状态\s*[：:]\s*draft\b/im.test(value)) errors.push('草案必须包含 状态：draft（批准前不得为 active）。')
  const versionMatch = /^\s*[-*]?\s*版本\s*[：:]\s*(\d+\.\d+)（draft）\s*$/im.exec(value)
  if (!versionMatch) errors.push(`草案必须包含 版本：${expectedVersion}（draft）。`)
  else if (versionMatch[1] !== expectedVersion) errors.push(`草案版本必须为 ${expectedVersion}（draft），实际为 ${versionMatch[1]}。`)
  if (!/^\s*[-*]?\s*负责人\s*[：:]\s*\S+/im.test(value)) errors.push('草案缺少负责人字段。')
  const fields = normalizeSopFields(rawFields)
  if (fields.steps.length === 0) errors.push('SOP 未提供任何步骤（steps 不能为空）。')
  const findings = detectSensitive(value)
  if (findings.length > 0) errors.push(`SOP 草案含疑似敏感内容（${findings.join('、')}）；已拒绝创建提案（不保存原文）。`)

  const placeholders = (value.match(/待确认/g) ?? []).length
  if (placeholders > 0) warnings.push(`草案中仍有 ${placeholders} 处“待确认”；批准前请补齐或明确接受。`)
  for (const item of fields.unresolved) warnings.push(`待确认事项：${item}`)
  if (fields.sources.length === 0) warnings.push('草案未提供权威来源；来源需人工核对。')

  const candidates = []
  for (const tool of fields.tools) if (tool.path !== '') candidates.push({ path: tool.path, role: 'tool' })
  for (const source of fields.sources) if (source.path !== '') candidates.push({ path: source.path, role: 'source' })
  const seen = new Set()
  for (const candidate of candidates) {
    const key = `${candidate.role}:${candidate.path}`
    if (seen.has(key)) continue
    seen.add(key)
    let status = 'unchecked'
    try {
      const normalized = candidate.path.replaceAll('\\', '/').replace(/^\.\/+/, '')
      if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(normalized) || normalized.includes('..')) status = 'invalid_path'
      else status = fs.statusForReference(normalized, () => false).status
    } catch { status = 'unreadable' }
    references.push({ ...candidate, status })
    if (status !== 'exists') warnings.push(`引用未验证（${candidate.role}）：${candidate.path}（${status}）；批准前请核对。`)
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings: [...new Set(warnings)],
    placeholders,
    references,
    sensitiveFindings: findings,
  }
}

/**
 * Turn a draft into the effective file content at approval time. This only
 * changes metadata lines (draft -> active, 0.1 -> 1.0, effective date).
 */
export function activateSopMarkdown(markdown, { now = new Date(), version = '1.0', draftVersion = null } = {}) {
  const value = String(markdown ?? '')
  if (!/^\s*[-*]?\s*状态\s*[：:]\s*draft\b/im.test(value)) {
    throw new AssistantError('SOP_ACTIVATION_FAILED', '草案缺少 状态：draft，无法安全转为 active。')
  }
  const targetVersion = normalizeSopVersion(version)
  if (targetVersion === null) throw new AssistantError('SOP_ACTIVATION_FAILED', `目标版本无效：${String(version)}。`)
  const expectedDraftVersion = normalizeSopVersion(draftVersion ?? (targetVersion === '1.0' ? '0.1' : targetVersion))
  const draftMatch = /^\s*[-*]?\s*版本\s*[：:]\s*(\d+\.\d+)（draft）\s*$/im.exec(value)
  if (!draftMatch || expectedDraftVersion === null || draftMatch[1] !== expectedDraftVersion) {
    throw new AssistantError('SOP_ACTIVATION_FAILED', `草案版本与预期 ${expectedDraftVersion ?? '?'} 不一致，拒绝激活。`)
  }
  const date = now.toISOString().slice(0, 10)
  let out = value.replace(/^(\s*[-*]?\s*状态\s*[：:]\s*).*$/im, (_match, prefix) => `${prefix}${SOP_ACTIVE_STATUS}`)
  out = out.replace(/^(\s*[-*]?\s*版本\s*[：:]\s*).*$/im, (_match, prefix) => `${prefix}${targetVersion}（active）`)
  out = out.replace(/^(\s*[-*]?\s*生效日期\s*[：:]\s*).*$/im, (_match, prefix) => `${prefix}${date}`)
  return out
}
