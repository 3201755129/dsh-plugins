/**
 * Conservative Markdown readers for the S2 brief.
 *
 * They extract only what the brief needs (current state, next step, blockers,
 * incomplete todos, active decisions, active SOP metadata). Format variations
 * degrade to lists / pointers instead of inventing structure. Nothing here
 * writes user files or calls a model.
 */
import { statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { AssistantError } from './errors.js'
import { sha256 } from './project-fs.js'

export const MAX_BRIEF_ITEM_CHARS = 180
const MAX_SOP_FILES = 100

/** Convert one Markdown line into compact plain text for the brief. */
export function cleanInlineMarkdown(value) {
  let text = String(value ?? '').replace(/\r?\n/g, ' ')
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (match, label, target) => {
    if (/^(?:https?:|mailto:|#)/i.test(target)) return label
    return label === target ? label : `${label}（${target}）`
  })
  text = text.replace(/`([^`]+)`/g, '$1')
  text = text.replace(/(\*\*|__)(.*?)\1/g, '$2')
  // Single-marker emphasis only at word boundaries; identifiers such as
  // plugin_manager / install_bundle must keep their underscores.
  text = text.replace(/(?<![\w])\*(?=\S)(.+?)(?<=\S)\*(?![\w])/g, '$1')
  text = text.replace(/(?<![\w])_(?=\S)(.+?)(?<=\S)_(?![\w])/g, '$1')
  text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
  return text.replace(/\s+/g, ' ').trim()
}

/** Truncate by Unicode code points without splitting a surrogate pair. */
export function truncateText(value, maxChars = MAX_BRIEF_ITEM_CHARS) {
  const text = String(value ?? '')
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

/**
 * Split Markdown into heading sections. Headings inside fenced code blocks are
 * ignored. A section's lines are the raw lines between its heading and the
 * next heading; headingLine is 1-based.
 */
export function splitMarkdownSections(markdown) {
  const lines = String(markdown ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const sections = []
  const preamble = []
  let current = null
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s{0,3}(?:```+|~~~+)/.test(line)) {
      inFence = !inFence
      if (current) current.lines.push({ text: line, line: i + 1 })
      else preamble.push({ text: line, line: i + 1 })
      continue
    }
    if (!inFence) {
      const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
      if (heading) {
        current = {
          level: heading[1].length,
          heading: heading[2].trim(),
          headingLine: i + 1,
          lines: [],
        }
        sections.push(current)
        continue
      }
    }
    if (current) current.lines.push({ text: line, line: i + 1 })
    else preamble.push({ text: line, line: i + 1 })
  }
  const title = sections.find((section) => section.level === 1)?.heading ?? null
  return { title, preamble, sections }
}

function extractListItems(section) {
  const items = []
  let paragraph = []
  let paragraphStart = 0
  let inFence = false
  const flush = () => {
    if (paragraph.length === 0) return
    const plain = cleanInlineMarkdown(paragraph.join(' '))
    if (plain !== '') items.push({ text: plain, raw: paragraph.join(' '), line: paragraphStart })
    paragraph = []
  }
  for (const { text, line } of section.lines) {
    const trimmed = text.trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      flush()
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (trimmed === '') { flush(); continue }
    if (trimmed.startsWith('>')) { flush(); continue }
    if (/^\s*\|/.test(text)) {
      flush()
      if (/^\s*\|?\s*:?-{2,}/.test(trimmed)) continue
      const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cleanInlineMarkdown(cell)).filter(Boolean)
      if (cells.length > 0) items.push({ text: cells.join(' · '), raw: trimmed, line })
      continue
    }
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(text)
    if (bullet) {
      flush()
      const plain = cleanInlineMarkdown(bullet[1])
      if (plain !== '') items.push({ text: plain, raw: bullet[1], line })
      continue
    }
    if (paragraph.length === 0) paragraphStart = line
    paragraph.push(trimmed)
  }
  flush()
  return items
}

function findAllSections(sections, pattern) {
  return sections.filter((section) => pattern.test(cleanInlineMarkdown(section.heading)))
}

const STATUS_HEADING = /当前状态|项目状态|现状|current\s+state|\bstatus\b/i
const NEXT_HEADING = /下一步|接下来|next\s+steps?|next\s+action/i
const BLOCKER_HEADING = /阻塞|注意事项|风险|坑|blockers?|attention|risks?/i

/**
 * Parse handoff.md conservatively.
 * @returns {{
 *   title: string|null, stage: string|null, asOf: string|null,
 *   statusItems: {text:string,line:number}[], nextItems: {text:string,line:number}[],
 *   blockerItems: {text:string,line:number}[],
 *   found: {status:boolean,next:boolean,blockers:boolean}
 * }}
 */
export function parseHandoff(markdown) {
  const { title, preamble, sections } = splitMarkdownSections(markdown)
  let stage = null
  let asOf = null
  const metaLines = [...preamble.map((line) => line.text), ...sections.flatMap((section) => section.lines.map((line) => line.text))]
  for (const raw of metaLines) {
    const line = cleanInlineMarkdown(raw)
    if (stage === null) {
      const match = /^(?:当前阶段|阶段目标|阶段|stage)\s*[：:]\s*(.+)$/i.exec(line)
      if (match) stage = truncateText(match[1], 120)
    }
    if (asOf === null) {
      const match = /^(?:写于|更新于|日期|last\s+updated)\s*[：:]\s*(.+)$/i.exec(line)
      if (match) asOf = truncateText(match[1], 60)
    }
  }
  const statusSection = findAllSections(sections, STATUS_HEADING)[0]
  const nextSection = findAllSections(sections, NEXT_HEADING)[0]
  const blockerSection = findAllSections(sections, BLOCKER_HEADING)[0]
  return {
    title,
    stage,
    asOf,
    statusItems: statusSection ? extractListItems(statusSection) : [],
    nextItems: nextSection ? extractListItems(nextSection) : [],
    blockerItems: blockerSection ? extractListItems(blockerSection) : [],
    found: {
      status: statusSection !== undefined,
      next: nextSection !== undefined,
      blockers: blockerSection !== undefined,
    },
  }
}

function decisionField(lines, names) {
  for (const { text } of lines) {
    const plain = cleanInlineMarkdown(text)
    for (const name of names) {
      const match = new RegExp(`^${name}\\s*[：:]\\s*(.+)$`).exec(plain)
      if (match) return match[1].trim()
    }
  }
  return null
}

function isInactiveDecision({ heading, status, statement, title }) {
  const haystack = `${heading} ${status ?? ''} ${statement ?? ''}`
  if (/已被.{0,24}取代|已被取代|已作废|已失效|废止|superseded|deprecated|rejected/i.test(haystack)) return true
  if (status) {
    if (/(?:草案|draft|待确认|无效|inactive|失效)/i.test(status)) return true
    if (!/(?:生效|有效|active|已批准|approved)/i.test(status)) return true
  }
  return false
}

function decisionHeadingLike(heading) {
  const plain = cleanInlineMarkdown(heading)
  return /\bD[-_ ]?\d+\b/i.test(plain)
    || /^(?:决定|规则|decision)\b/i.test(plain)
    || /决定|规则/.test(plain)
}

function parseDecisionSections(sections) {
  const items = []
  for (const section of sections) {
    if (section.level < 2) continue
    const heading = cleanInlineMarkdown(section.heading)
    const fields = section.lines.map((line) => cleanInlineMarkdown(line.text)).filter(Boolean)
    const hasField = fields.some((line) => /^(?:决定|规则|状态|日期|原因)\s*[：:]/.test(line))
    if (!decisionHeadingLike(section.heading) && !hasField) continue
    if (/相关入口|参考|来源|目录/.test(heading) && !/\bD[-_ ]?\d+\b/i.test(heading)) continue
    const idMatch = /\b(D[-_ ]?\d+)\b/i.exec(heading) ?? /\b(D[-_ ]?\d+)\b/i.exec(fields.join('\n'))
    const id = idMatch ? idMatch[1].replace(/[_\s]/g, '-').toUpperCase() : null
    const title = heading.replace(/^\s*D[-_ ]?\d+\s*[：:\-—]?\s*/i, '').replace(/^(?:决定|规则|decision)\s*[：:\-—]?\s*/i, '').trim() || null
    const status = decisionField(section.lines, ['状态', 'status'])
    const date = decisionField(section.lines, ['日期', 'date'])
    const statement = decisionField(section.lines, ['决定', '规则', '内容', 'statement', 'rule'])
    let fallbackStatement = null
    if (statement === null) {
      for (const raw of section.lines) {
        const plain = cleanInlineMarkdown(raw.text)
        if (plain === '') continue
        if (/^(?:状态|日期|原因|status|date|reason)\s*[：:]/i.test(plain)) continue
        if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(raw.text)) { fallbackStatement = cleanInlineMarkdown(raw.text); break }
      }
    }
    const finalStatement = statement ?? fallbackStatement ?? title
    if (finalStatement === null || finalStatement === '') continue
    const active = !isInactiveDecision({ heading, status, statement: finalStatement, title })
    items.push({
      id,
      title,
      statement: finalStatement,
      reason: decisionField(section.lines, ['原因', 'reason']),
      status: status ?? null,
      date: date ?? null,
      line: section.headingLine,
      active,
    })
  }
  return items
}

function parseDecisionFallback(preamble, sections) {
  const lines = [...preamble]
  for (const section of sections) {
    lines.push(...section.lines)
  }
  const items = []
  for (let index = 0; index < lines.length; index++) {
    const { text, line } = lines[index]
    const trimmed = text.trim()
    if (trimmed === '' || trimmed.startsWith('>') || // heading-like fragments are not decisions
        /^\s*\|?\s*:?-{2,}/.test(trimmed)) continue
    let candidate = null
    if (/^\s*\|/.test(trimmed)) {
      // A table's header row is followed by a separator row; ignore the header.
      const nextLine = lines[index + 1]?.text ?? ''
      if (/^\s*\|?\s*:?-{2,}/.test(nextLine.trim())) continue
      const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cleanInlineMarkdown(cell)).filter(Boolean)
      if (cells.length >= 2) candidate = cells.join(' · ')
    } else {
      const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(text)
      if (bullet) candidate = cleanInlineMarkdown(bullet[1])
    }
    if (!candidate) continue
    const idMatch = /\b(D[-_ ]?\d+)\b/i.exec(candidate)
    const id = idMatch ? idMatch[1].replace(/[_\s]/g, '-').toUpperCase() : null
    if (candidate.length < 4) continue
    items.push({
      id,
      title: null,
      statement: candidate,
      reason: null,
      status: null,
      date: null,
      line,
      active: !/已作废|已失效|已被.*取代|superseded|deprecated/i.test(candidate),
    })
  }
  return items
}

/**
 * Parse decisions.md: D-xx-style blocks first, list/table lines as fallback.
 */
export function parseDecisions(markdown) {
  const { title, preamble, sections } = splitMarkdownSections(markdown)
  let items = parseDecisionSections(sections)
  if (items.length === 0) items = parseDecisionFallback(preamble, sections)
  return { title, items }
}

/**
 * Parse todo.md checkboxes; fall back to bullets under an "未完成/待办" heading.
 * Checked and unchecked items are kept separate; file order is preserved.
 */
export function parseTodo(markdown) {
  const { title, preamble, sections } = splitMarkdownSections(markdown)
  const incomplete = []
  const completed = []
  const checkbox = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/
  for (const section of sections) {
    for (const { text, line } of section.lines) {
      const match = checkbox.exec(text)
      if (!match) continue
      const plain = cleanInlineMarkdown(match[2])
      if (plain === '') continue
      if (match[1] === ' ') incomplete.push({ text: plain, line })
      else completed.push({ text: plain, line })
    }
  }
  if (incomplete.length === 0 && completed.length === 0) {
    const candidates = sections.filter((section) => /未完成|待办|todo|next/i.test(section.heading) && !/已完成|completed|done/i.test(section.heading))
    for (const candidate of candidates) {
      const items = extractListItems(candidate)
      if (items.length > 0) {
        for (const item of items) incomplete.push({ text: item.text, line: item.line })
        break
      }
    }
  }
  return { title, incomplete, completed }
}

/**
 * Parse one SOP document's effective metadata. `active` is deliberately
 * strict: draft/reviewed/pending/superseded documents never become active.
 */
export function parseSop(markdown, path = '') {
  const { title, preamble, sections } = splitMarkdownSections(markdown)
  const lines = [...preamble.map((line) => line.text), ...sections.flatMap((section) => section.lines.map((line) => line.text))]
  const field = (names) => {
    for (const raw of lines) {
      const line = cleanInlineMarkdown(raw)
      for (const name of names) {
        const match = new RegExp(`^${name}\\s*[：:]\\s*(.+)$`).exec(line)
        if (match) return match[1].trim()
      }
    }
    return null
  }
  const statusRaw = field(['状态', 'status'])
  // Strict metadata match: "inactive"/"not active" are not active, and a
  // parenthetical note such as "生效（但已被取代）" is still rejected.
  const statusText = typeof statusRaw === 'string' ? statusRaw.trim() : ''
  const active = /^(?:active|生效|已批准|approved|有效)(?:\s*[（(][^）)]*[）)])?$/i.test(statusText)
    && !/(?:draft|草案|未生效|pending|待批|reviewed|rejected|superseded|deprecated|作废|失效|未批准|inactive|not\s+active|已被.*取代|已取代)/i.test(statusText)
  const heading = title ?? basename(path)
  const idMatch = /\b(SOP-[A-Za-z0-9_-]+)\b/i.exec(heading)
  const id = idMatch ? idMatch[1].toUpperCase() : basename(path, extname(path))
  return {
    path,
    id,
    title: heading,
    status: statusRaw,
    version: field(['版本', 'version']),
    owner: field(['负责人', 'owner']),
    effectiveDate: field(['生效日期', 'effective date']),
    active,
  }
}

function listSopFiles(fs, sopDir) {
  const base = String(sopDir ?? '').replaceAll('\\', '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (base === '') return []
  const queue = [base]
  const out = []
  while (queue.length > 0 && out.length < MAX_SOP_FILES) {
    const dir = queue.shift()
    let entries
    try { entries = fs.readdir(dir) } catch { continue }
    for (const entry of entries) {
      if (out.length >= MAX_SOP_FILES) break
      if (entry.kind === 'dir') {
        if (!/(?:^|\/)(?:node_modules|\.git)(?:\/|$)/.test(entry.path)) queue.push(entry.path)
      } else if (entry.kind === 'file' && /\.(?:md|markdown)$/i.test(entry.name)) {
        out.push(entry.path)
      }
    }
  }
  return out.sort()
}

function countOpenQuestions(raw) {
  if (raw === null || raw === undefined) return 0
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.questions) ? raw.questions : []
  return list.filter((item) => item && typeof item === 'object' && (item.status === undefined || item.status === 'open')).length
}

/**
 * Read only the canonical files needed for the brief (handoff, decisions,
 * todo, SOP docs) plus the open-question count. Never reads proposals or
 * arbitrary project files. Each read is bounded and through ProjectFS.
 */
export function loadCanonicalSources({ fs, config, now = new Date() }) {
  const maxRead = Math.max(1, Number(config?.scan?.maxIndexFileBytes ?? 262144))
  const sopDir = String(config?.sop?.dir ?? 'docs/SOP')
  const sources = []
  const missingSources = []
  const sourceErrors = []

  const readOne = (path, kind) => {
    try {
      const { abs } = fs.resolveUserPath(path)
      const stat = statSync(abs)
      const bytes = fs.readUserBytes(path, { maxBytes: maxRead })
      const text = bytes.toString('utf8')
      const record = {
        path,
        kind,
        sha256: sha256(bytes),
        bytes: bytes.length,
        mtimeMs: stat.mtimeMs,
        mtime: new Date(stat.mtimeMs).toISOString(),
        text,
      }
      return record
    } catch (error) {
      const reason = error instanceof AssistantError ? error.code : 'READ_FAILED'
      if (error instanceof AssistantError && error.code === 'NOT_FOUND') missingSources.push(path)
      else sourceErrors.push({ path, reason })
      return null
    }
  }

  const handoffRecord = readOne('handoff.md', 'handoff')
  const decisionsRecord = readOne('decisions.md', 'decisions')
  const todoRecord = readOne('todo.md', 'todo')
  if (handoffRecord) sources.push(handoffRecord)
  if (decisionsRecord) sources.push(decisionsRecord)
  if (todoRecord) sources.push(todoRecord)

  const handoff = handoffRecord ? parseHandoff(handoffRecord.text) : parseHandoff('')
  const decisions = decisionsRecord ? parseDecisions(decisionsRecord.text) : parseDecisions('')
  const todo = todoRecord ? parseTodo(todoRecord.text) : parseTodo('')

  const sops = []
  const activeSops = []
  for (const path of listSopFiles(fs, sopDir)) {
    const record = readOne(path, 'sop')
    if (!record) continue
    const parsed = parseSop(record.text, path)
    sops.push(parsed)
    if (parsed.active) {
      activeSops.push(parsed)
      sources.push(record)
    }
  }

  let questionsRaw = null
  try { questionsRaw = fs.readStateJson('state/questions.json', null) } catch { questionsRaw = null }
  const questionsCount = countOpenQuestions(questionsRaw)

  const hasUsableContent = handoff.statusItems.length > 0
    || handoff.nextItems.length > 0
    || handoff.blockerItems.length > 0
    || decisions.items.some((item) => item.active)
    || todo.incomplete.length > 0
    || activeSops.length > 0

  return {
    parsedAt: now.toISOString(),
    handoff,
    decisions,
    todo,
    sops,
    activeSops,
    sources: sources.map(({ text, ...metadata }) => metadata),
    missingSources,
    sourceErrors,
    questionsCount,
    hasUsableContent,
  }
}
