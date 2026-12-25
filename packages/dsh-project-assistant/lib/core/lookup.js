/**
 * S5 read-only lookup over ACTIVE canonical knowledge only.
 *
 * Sources: active decisions in decisions.md, handoff state/next/blockers,
 * incomplete todos, and active SOP metadata/steps. Pending proposals,
 * candidates, rejected/stale items and audit/log secrets are never returned.
 * The Worker can follow the returned path with its ordinary read tools to see
 * the full authoritative text.
 */
import { loadCanonicalSources, splitMarkdownSections } from './canonical-parser.js'
import { sanitizeForReport } from './close-protocol.js'
import { AssistantError } from './errors.js'

export const LOOKUP_KINDS = Object.freeze(['status', 'decision', 'sop', 'handoff', 'todo'])
const KIND_ALIASES = { rules: 'decision', rule: 'decision', decisions: 'decision', sops: 'sop', handoffs: 'handoff', todos: 'todo', state: 'handoff' }
const MAX_QUERY_CHARS = 200
const MAX_SNIPPET_CHARS = 320

function queryTerms(query) {
  const normalized = query.trim().toLowerCase()
  if (normalized === '') return []
  const terms = new Set(normalized.split(/[\s,，;；、]+/).filter(Boolean))
  // Add CJK bigrams so a natural Chinese topic can match even without spaces.
  for (const run of normalized.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length <= 2) continue
    for (let i = 0; i < run.length - 1; i += 1) terms.add(run.slice(i, i + 2))
  }
  return [...terms]
}

function scoreEntry(entry, query, terms) {
  if (query.trim() === '') return entry.kind === 'status' ? 0.5 : 1
  const title = String(entry.title ?? '').toLowerCase()
  const haystack = `${entry.id ?? ''}\n${title}\n${entry.snippet ?? ''}\n${entry.source ?? ''}`.toLowerCase()
  let score = 0
  const whole = query.trim().toLowerCase()
  if (haystack.includes(whole)) score += 8
  for (const term of terms) {
    if (!term) continue
    if (title.includes(term)) score += 4
    let from = 0
    let hits = 0
    while (hits < 6) {
      const at = haystack.indexOf(term, from)
      if (at < 0) break
      hits += 1
      from = at + term.length
    }
    score += hits
  }
  return score
}

function snippet(text, max = MAX_SNIPPET_CHARS) {
  return sanitizeForReport(String(text ?? '').replace(/\s+/g, ' ').trim(), max).text
}

function buildSopEntry(fs, sop) {
  let text = ''
  try { text = fs.readUserText(sop.path, { maxBytes: 256 * 1024 }) } catch { text = '' }
  const { sections } = splitMarkdownSections(text)
  const purpose = sections.find((section) => /目的与范围|purpose/i.test(section.heading))
  const steps = sections.find((section) => /步骤|steps?/i.test(section.heading) && !/失败|验收/i.test(section.heading))
  const purposeText = purpose ? purpose.lines.map((line) => line.text.trim()).filter(Boolean).join(' ').slice(0, 180) : ''
  const stepItems = steps ? steps.lines.map((line) => line.text.trim()).filter((line) => line !== '' && !/^```/.test(line)).slice(0, 4) : []
  const parts = []
  if (purposeText) parts.push(purposeText)
  if (stepItems.length > 0) parts.push(`关键步骤：${stepItems.join(' ').slice(0, 220)}`)
  return {
    kind: 'sop', id: sop.id, title: sop.title ?? sop.id, source: sop.path,
    version: sop.version ?? null, owner: sop.owner ?? null, status: 'active',
    snippet: snippet(parts.join(' ') || '（SOP 正文为空或不可读；请直接读取权威文件）'),
  }
}

/**
 * @param {{fs: object, config: object, project?: object, query?: string, kinds?: string[]|null, maxResults?: number, now?: Date}} input
 */
export function lookupProject({ fs, config, project = null, query = '', kinds = null, maxResults = 8, now = new Date() } = {}) {
  const rawQuery = String(query ?? '').trim()
  if (rawQuery.length > MAX_QUERY_CHARS) throw new AssistantError('LOOKUP_QUERY_TOO_LONG', `query 不能超过 ${MAX_QUERY_CHARS} 个字符。`)
  const requested = Array.isArray(kinds) && kinds.length > 0 ? kinds : null
  const appliedKinds = requested === null
    ? [...LOOKUP_KINDS]
    : [...new Set(requested.map((item) => KIND_ALIASES[String(item).toLowerCase()] ?? String(item).toLowerCase()))]
  const invalid = appliedKinds.filter((item) => !LOOKUP_KINDS.includes(item))
  if (invalid.length > 0) throw new AssistantError('LOOKUP_KIND_INVALID', `kinds 只支持 ${LOOKUP_KINDS.join('、')}；收到 ${invalid.join('、')}。`)
  const limit = Math.max(1, Math.min(20, Number.isInteger(maxResults) ? maxResults : 8))
  const canonical = loadCanonicalSources({ fs, config, now })
  const entries = []

  if (appliedKinds.includes('decision')) {
    for (const item of canonical.decisions.items) {
      if (!item.active) continue
      entries.push({
        kind: 'decision', id: item.id ?? null, title: item.title || item.id || '决定',
        source: `decisions.md:${item.line ?? '?'}`, snippet: snippet([item.title, item.statement].filter(Boolean).join(' — ') || '（空条目）'),
      })
    }
  }
  if (appliedKinds.includes('handoff')) {
    for (const [label, items] of [['当前状态', canonical.handoff.statusItems], ['下一步', canonical.handoff.nextItems], ['阻塞/风险', canonical.handoff.blockerItems]]) {
      for (const item of items) entries.push({ kind: 'handoff', title: label, source: `handoff.md:${item.line ?? '?'}`, snippet: snippet(item.text) })
    }
  }
  if (appliedKinds.includes('todo')) {
    for (const item of canonical.todo.incomplete) entries.push({ kind: 'todo', title: '未完成待办', source: `todo.md:${item.line ?? '?'}`, snippet: snippet(item.text) })
  }
  if (appliedKinds.includes('sop')) {
    for (const sop of canonical.activeSops) entries.push(buildSopEntry(fs, sop))
  }
  if (appliedKinds.includes('status')) {
    entries.push({
      kind: 'status', title: '项目状态（派生物）', source: `state/（${canonical.parsedAt}）`,
      snippet: snippet(`项目：${project?.name ?? '已注册项目'}；生效决定 ${canonical.decisions.items.filter((item) => item.active).length} 条；未完成待办 ${canonical.todo.incomplete.length} 条；生效 SOP ${canonical.activeSops.length} 条；open 冲突 ${canonical.questionsCount ?? 0} 个（只计数量，不返回内容）。`),
    })
  }
  const terms = queryTerms(rawQuery)
  const scored = entries.map((entry) => ({ ...entry, score: scoreEntry(entry, rawQuery, terms) }))
    .filter((entry) => rawQuery === '' || entry.score > 0)
    .sort((a, b) => b.score - a.score || String(a.kind).localeCompare(String(b.kind)) || String(a.source).localeCompare(String(b.source)))
  const selected = scored.slice(0, limit).map(({ score, ...entry }) => entry)
  return {
    project: project ? { projectId: project.projectId, name: project.name } : null,
    query: rawQuery,
    kinds: appliedKinds,
    matches: selected,
    totalBeforeLimit: scored.length,
    truncated: scored.length > selected.length,
    activeCounts: {
      decisions: canonical.decisions.items.filter((item) => item.active).length,
      sops: canonical.activeSops.length,
      todoIncomplete: canonical.todo.incomplete.length,
      openQuestions: canonical.questionsCount ?? 0,
    },
    note: selected.length === 0
      ? '没有匹配的生效条目。只返回生效的决定/SOP/交接/待办；不生成或推断 SOP/规则。'
      : '只读查询：仅生效材料；pending/候选/拒绝/失效条目与审计秘密不返回。请按 source 路径读取权威全文。',
  }
}

export function renderLookupResult(result) {
  const lines = []
  lines.push(`项目助理只读查询：${result.project?.name ?? '?'}；query=${JSON.stringify(result.query)}`)
  if (result.matches.length === 0) {
    lines.push(`- ${result.note}`)
    lines.push(`- 生效计数：决定 ${result.activeCounts.decisions}、SOP ${result.activeCounts.sops}、未完成待办 ${result.activeCounts.todoIncomplete}、open 冲突 ${result.activeCounts.openQuestions}`)
    return lines.join('\n')
  }
  for (const item of result.matches) {
    const id = item.id ? ` ${item.id}` : ''
    const version = item.version ? ` v${item.version}` : ''
    lines.push(`- [${item.kind}]${id} ${item.title}${version} — ${item.source}`)
    lines.push(`  ${item.snippet}`)
  }
  if (result.truncated) lines.push(`- 结果已截断：共 ${result.totalBeforeLimit} 条匹配，仅显示前 ${result.matches.length} 条；请缩小 query 或按 source 路径读全文。`)
  lines.push(`- ${result.note}`)
  return lines.join('\n')
}
