import { basename, extname, posix } from 'node:path'
import { AssistantError } from './errors.js'
import {
  HANDOFF_STALE_DAYS,
  OPTIONAL_CANONICAL_FILES,
  REQUIRED_CANONICAL_FILES,
  SCHEMA_VERSION,
  normalizeStateDir,
} from './defaults.js'
import { isExcluded } from './glob.js'
import { sha256 } from './project-fs.js'

export const TEXT_EXTENSIONS = Object.freeze(new Set([
  '.md', '.markdown', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.ps1', '.psm1', '.psd1', '.sh', '.bash',
  '.cmd', '.bat', '.sas', '.r', '.sql', '.do', '.c', '.h', '.cpp', '.hpp', '.cs', '.java', '.go',
  '.rs', '.rb', '.pl', '.php', '.xml', '.html', '.htm', '.css', '.csv', '.tsv',
]))

export const BINARY_EXTENSIONS = Object.freeze(new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf', '.zip', '.gz', '.7z', '.rar',
  '.tar', '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.sas7bdat', '.xpt', '.rds', '.rdata',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.parquet', '.pkl', '.pickle', '.db', '.sqlite',
  '.woff', '.woff2', '.ttf', '.otf', '.mp3', '.mp4', '.mov', '.avi', '.wav', '.class', '.jar', '.o', '.obj',
]))

const LANGUAGE_BY_EXT = Object.freeze({
  '.md': 'markdown', '.markdown': 'markdown', '.txt': 'text',
  '.json': 'json', '.jsonl': 'jsonl', '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml',
  '.ini': 'config', '.cfg': 'config', '.conf': 'config',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript', '.py': 'python',
  '.ps1': 'powershell', '.psm1': 'powershell', '.psd1': 'powershell',
  '.sh': 'shell', '.bash': 'shell', '.cmd': 'batch', '.bat': 'batch',
  '.sas': 'sas', '.r': 'r', '.sql': 'sql', '.do': 'stata',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cs': 'csharp', '.java': 'java',
  '.go': 'go', '.rs': 'rust', '.rb': 'ruby', '.pl': 'perl', '.php': 'php',
  '.xml': 'xml', '.html': 'html', '.htm': 'html', '.css': 'css', '.csv': 'csv', '.tsv': 'tsv',
})

const SOURCE_EXTENSIONS = Object.freeze(new Set([
  ...Object.keys(LANGUAGE_BY_EXT).filter((ext) => !['.md', '.markdown', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.xml', '.html', '.htm', '.css', '.csv', '.tsv'].includes(ext)),
]))

const SOURCE_DIRS = ['scripts/', 'script/', 'src/', 'lib/', 'bin/', 'tools/', 'programs/']
const TEMPLATE_DIRS = ['templates/', 'template/']
const OUTPUT_DIRS = ['deliver/', 'deliverables/', 'out/', 'output/', 'dist/', 'build/', 'release/', 'artifacts/', 'reports/']
const ARCHIVE_DIRS = ['archive/', 'archives/', 'old/', 'legacy/', 'backup/', 'backups/']
const LOG_DIRS = ['logs/', 'log/']
const ARCHIVE_EXTENSIONS = ['.bak', '.old', '.orig', '.backup']
const TEMPLATE_EXTENSIONS = ['.tmpl', '.template', '.tpl']

const PLACEHOLDER_RE = /<[^<>\n]{1,80}>|(?:\bTODO\b|\bTBD\b|待补充|待确认|待填写|待补全|占位)/
const MAX_REFERENCES_PER_FILE = 200

function lowerRel(rel) {
  return String(rel).replaceAll('\\', '/').toLowerCase()
}

function isUnder(relLower, dirs) {
  return dirs.some((dir) => relLower === dir.slice(0, -1) || relLower.startsWith(dir))
}

function isCanonicalPath(relLower, sopDirLower) {
  if (REL_REQUIRED_SET.has(relLower) || REL_OPTIONAL_SET.has(relLower)) return true
  return relLower === sopDirLower || relLower.startsWith(`${sopDirLower}/`)
}

const REL_REQUIRED_SET = new Set(REQUIRED_CANONICAL_FILES.map(lowerRel))
const REL_OPTIONAL_SET = new Set(OPTIONAL_CANONICAL_FILES.map(lowerRel))

/**
 * Classify a relative path. Labels are descriptive only; nothing is moved.
 * @param {string} relPosix
 * @param {{stateDir?: string, sopDir?: string}} [options]
 */
export function classifyFile(relPosix, { stateDir = '.dsh-assistant', sopDir = 'docs/SOP' } = {}) {
  const rel = String(relPosix).replaceAll('\\', '/').replace(/^\.\/+/, '')
  const lower = rel.toLowerCase()
  const state = lowerRel(stateDir).replace(/\/+$/, '')
  const sop = lowerRel(sopDir).replace(/\/+$/, '')
  const ext = extname(lower)
  const name = posix.basename(lower)

  if (lower === state || lower.startsWith(`${state}/`)) {
    return { category: 'derived', authority: false, purpose: '插件派生/状态（非权威，不参与扫描）' }
  }
  if (isCanonicalPath(lower, sop)) {
    let label = '权威材料'
    if (lower === 'agents.md') label = '项目规则'
    else if (lower === 'decisions.md') label = '规则/口径/决定'
    else if (lower === 'handoff.md') label = '交接状态'
    else if (lower === 'todo.md') label = '待办'
    else if (lower === 'docs/project-notes.md') label = '项目说明/背景'
    else if (lower === sop || lower.startsWith(`${sop}/`)) label = 'SOP（草案须经批准才是生效版本）'
    return { category: 'canonical', authority: true, purpose: `权威：${label}` }
  }
  if (isUnder(lower, ARCHIVE_DIRS) || ARCHIVE_EXTENSIONS.some((suffix) => lower.endsWith(suffix)) || lower.endsWith('~')) {
    return { category: 'archive', authority: false, purpose: '旧版/归档（仅参考，不是现行口径）' }
  }
  if (isUnder(lower, OUTPUT_DIRS)) {
    return { category: 'output', authority: false, purpose: '交付/输出（派生产物，非权威；不得单独作为规则依据）' }
  }
  if (isUnder(lower, TEMPLATE_DIRS) || TEMPLATE_EXTENSIONS.some((suffix) => lower.endsWith(suffix))) {
    return { category: 'template', authority: false, purpose: '模板' }
  }
  if (isUnder(lower, LOG_DIRS) || ext === '.log') {
    return { category: 'log', authority: false, purpose: '日志（仅元数据，不全量读取）' }
  }
  if (SOURCE_DIRS.some((dir) => lower.startsWith(dir)) || SOURCE_EXTENSIONS.has(ext)) {
    return { category: 'source', authority: false, purpose: '程序/脚本（只读，不执行）' }
  }
  if (lower.startsWith('docs/') || lower.startsWith('doc/')) {
    return { category: 'unknown', authority: false, purpose: '一般文档（未声明为权威，须人工判断）' }
  }
  return { category: 'unknown', authority: false, purpose: '未分类；需人工判断用途' }
}

export function isTextCandidate(relPosix, category) {
  if (category === 'log') return false
  const ext = extname(String(relPosix).toLowerCase())
  return TEXT_EXTENSIONS.has(ext)
}

/**
 * Decode one bounded text candidate for metadata/reference extraction.
 * Windows PowerShell redirection commonly writes UTF-16LE with a BOM; reading
 * those bytes as UTF-8 interleaves NUL bytes into every character and invents
 * bogus path references. Content hashes stay over the original bytes.
 */
export function decodeIndexedText(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString('utf16le')
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  }
  return bytes.toString('utf8').replace(/^\uFEFF/, '')
}

function shortText(value, max = 160) {
  const cleaned = String(value)
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned
}

function stripInlineMarkdown(value) {
  return String(value)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*\d+[.)]\s+/, '')
    .trim()
}

/** Extract a conservative title/summary/content flags from indexed text. */
export function extractContentMeta(text, relPosix) {
  const ext = extname(String(relPosix).toLowerCase())
  const base = basename(relPosix)
  const content = String(text).replace(/^\uFEFF/, '')
  const trimmed = content.trim()
  const flags = []
  if (trimmed === '') flags.push('empty')
  else if (PLACEHOLDER_RE.test(content)) flags.push('placeholder')
  let title = base
  let summary = null

  if (ext === '.md' || ext === '.markdown') {
    const lines = content.split(/\r?\n/)
    let inFence = false
    let titleFound = false
    for (const line of lines) {
      if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue }
      if (inFence) continue
      const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
      if (heading && !titleFound) {
        title = shortText(stripInlineMarkdown(heading[1]), 80)
        titleFound = true
        continue
      }
      if (summary === null && heading === null && line.trim() !== '' && !/^\s*([-*_])\s*(\1\s*){2,}$/.test(line) && !/^\s*\|/.test(line)) {
        const candidate = stripInlineMarkdown(line)
        if (candidate !== '') summary = shortText(candidate, 160)
      }
    }
  } else {
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (i === 0 && line.startsWith('#!')) continue
      if (line.trim() === '') continue
      const comment = /^\s*(?:#|\/\/|--|;|\*)\s*(.+?)\s*$/.exec(line)
      if (comment) {
        if (summary === null) summary = shortText(comment[1], 160)
        break
      }
      if (summary === null && /^[A-Za-z0-9_$({[<]/.test(line)) {
        // Do not claim a summary from an arbitrary code line.
        break
      }
    }
  }
  return { title: shortText(title, 80), summary, contentFlags: flags }
}

function lineNumberAt(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line += 1
  return line
}

function normalizeLinkTarget(raw) {
  let value = String(raw).trim()
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim()
  // Drop an optional Markdown link title: path "title".
  const titled = /^(.+?)\s+["'][^"']*["']\s*$/.exec(value)
  if (titled) value = titled[1].trim()
  return value
}

function isSkippableLinkTarget(target) {
  if (target === '' || target.startsWith('#')) return true
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) return true
  if (/[<>{}*]/.test(target)) return true
  return false
}

function looksLikeInlinePath(value) {
  if (value === '' || /\s/.test(value)) return false
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) return false
  if (value.startsWith('#') || /[<>{}*|]/.test(value)) return false
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('./') || value.startsWith('../') || value.startsWith('/')) return true
  if (value.includes('/') || value.includes('\\')) return true
  const ext = extname(value).toLowerCase()
  return ['.md', '.ps1', '.py', '.sas', '.js', '.ts', '.json', '.yml', '.yaml', '.jsonl', '.cmd', '.sh', '.bat', '.log', '.csv', '.xlsx', '.pdf'].includes(ext)
}

/**
 * Extract conservative local references from Markdown links and inline code
 * spans. URLs, anchors, placeholders and globs are ignored. This is only a
 * pointer/existence check; nothing is executed.
 */
export function extractLocalReferences(text, relPosix) {
  const content = String(text)
  const found = []
  const add = (raw, index, kind) => {
    if (found.length >= MAX_REFERENCES_PER_FILE) return
    const target = normalizeLinkTarget(raw)
    if (isSkippableLinkTarget(target)) return
    if (/[\u0000-\u001F\u007F]/.test(target)) return
    const line = lineNumberAt(content, index)
    if (found.some((item) => item.target === target && item.line === line)) return
    found.push({ target: target.replaceAll('\\', '/'), line, kind })
  }

  const linkRe = /!?\[[^\]\n]*\]\(([^)\n]+)\)/g
  for (const match of content.matchAll(linkRe)) add(match[1], match.index ?? 0, 'markdown_link')

  const codeRe = /`([^`\n]+)`/g
  for (const match of content.matchAll(codeRe)) {
    const value = match[1].trim()
    if (looksLikeInlinePath(value)) add(value, match.index ?? 0, 'inline_code')
  }
  return found
}

/**
 * Resolve one raw reference relative to its source file. Returns
 * `{outsideRoot:true, target:null}` for traversal / other absolute paths;
 * callers report that as an issue without touching disk outside the root.
 */
export function resolveReferenceTarget(fromRel, rawTarget) {
  let target = String(rawTarget).trim().replaceAll('\\', '/')
  const hashIndex = target.indexOf('#')
  if (hashIndex >= 0) target = target.slice(0, hashIndex)
  if (target === '') return { outsideRoot: false, target: fromRel }
  if (/^[A-Za-z]:\//.test(target) || target.startsWith('//')) {
    return { absolute: true, target }
  }
  if (target.startsWith('/')) target = target.slice(1)
  const sourceDir = posix.dirname(fromRel.replaceAll('\\', '/'))
  const joined = sourceDir === '.' ? target : posix.join(sourceDir, target)
  let normalized = posix.normalize(joined).replace(/\/+$/, '')
  if (normalized === '.' || normalized === '') normalized = ''
  if (normalized === '..' || normalized.startsWith('../')) return { outsideRoot: true, target: null }
  return { outsideRoot: false, target: normalized }
}

function formatUtc(isoOrMs) {
  const date = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs)
  if (Number.isNaN(date.getTime())) return String(isoOrMs ?? '')
  return `${date.toISOString().slice(0, 19).replace('T', ' ')}Z`
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`
}

function mdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
}

function mdCode(value) {
  return `\`${mdCell(value).replaceAll('`', "'")}\``
}

function hashCell(entry) {
  if (entry.contentHash) return mdCode(entry.contentHash)
  return `—（${mdCell(entry.hashSkippedReason || 'metadata_only')}）`
}

/**
 * Bounded, deterministic inventory scan. Reads only small text candidates;
 * never renames/moves/deletes/creates a user file. Returns a serializable
 * index object; callers persist it under the plugin state dir.
 *
 * @param {{
 *   fs: import('./project-fs.js').ProjectFS,
 *   project: {projectId: string, root: string, name?: string},
 *   config: Record<string, any>,
 *   previousIndex?: object|null,
 *   now?: Date,
 *   excludedProjectRoots?: string[],
 * }} input
 */
export function scanProject({ fs, project, config, previousIndex = null, now = new Date(), excludedProjectRoots = [] }) {
  const startedAtMs = Date.now()
  const stateDir = normalizeStateDir(config.stateDir)
  const sopDir = String(config.sop?.dir ?? 'docs/SOP')
  const patterns = config.exclude
  const limits = { ...config.scan }
  const nestedProjectRoots = [...new Set((excludedProjectRoots ?? [])
    .map((value) => String(value).replaceAll('\\', '/').replace(/^\.\/+/, '').replace(/\/+$/, ''))
    .filter((value) => value !== '' && value !== '.' && !value.startsWith('../')))]
  const isNestedProjectPath = (rel) => nestedProjectRoots.some((root) => rel === root || rel.startsWith(`${root}/`))
  const excludedNestedProjectPaths = new Set()
  const prevByPath = new Map()
  if (previousIndex && Array.isArray(previousIndex.files)) {
    for (const entry of previousIndex.files) {
      if (entry && typeof entry.path === 'string') prevByPath.set(entry.path, entry)
    }
  }

  const files = []
  const missing = []
  const skippedLinks = []
  const skipped = []
  const unreadable = []
  const scannedDirs = new Set([''])
  const scannedFiles = new Set()
  let entriesScanned = 0
  let filesTruncated = false
  let contentBudgetExhausted = false
  let excludedDirectories = 0
  let excludedFiles = 0
  let contentFilesRead = 0
  let contentBytesRead = 0
  let reusedEntries = 0
  let unreadableDirectories = 0
  let totalBytes = 0
  const queue = ['']

  outer:
  for (let qi = 0; qi < queue.length; qi++) {
    const relDir = queue[qi]
    let entries
    try {
      entries = fs.readdir(relDir)
    } catch (error) {
      unreadableDirectories += 1
      unreadable.push({ path: relDir || '.', reason: error?.code ?? 'READ_FAILED' })
      continue
    }
    for (const entry of entries) {
      const rel = entry.path
      if (entry.kind === 'unreadable') {
        unreadable.push({ path: rel, reason: entry.reason ?? 'LSTAT_FAILED' })
        continue
      }
      if (isNestedProjectPath(rel)) {
        // Another explicitly registered project lies inside this root. Exclude
        // its entire subtree so parent and child never share a map, hashes or
        // content reads (FR-01). Never descend into it.
        if (entry.kind === 'dir') excludedNestedProjectPaths.add(rel)
        continue
      }
      if (isExcluded(rel, patterns, stateDir)) {
        if (entry.kind === 'dir') excludedDirectories += 1
        else excludedFiles += 1
        continue
      }
      if (entriesScanned >= limits.maxFiles) {
        filesTruncated = true
        break outer
      }
      entriesScanned += 1
      if (entry.kind === 'link') {
        skippedLinks.push({ path: rel, reason: 'symlink_or_junction_not_followed' })
        continue
      }
      if (entry.kind === 'dir') {
        const real = fs.inspectReal(rel)
        if (!real.ok) {
          if (real.reason === 'OUTSIDE_ROOT' || real.reason === 'LINK_REDIRECT') {
            skippedLinks.push({ path: rel, reason: `directory_${real.reason.toLowerCase()}` })
          } else {
            unreadable.push({ path: rel, reason: real.reason })
          }
          continue
        }
        scannedDirs.add(rel)
        queue.push(rel)
        continue
      }
      if (entry.kind !== 'file') {
        skipped.push({ path: rel, reason: 'not_regular_file' })
        continue
      }

      const real = fs.inspectReal(rel)
      if (!real.ok) {
        if (real.reason === 'OUTSIDE_ROOT' || real.reason === 'LINK_REDIRECT') {
          skippedLinks.push({ path: rel, reason: `file_${real.reason.toLowerCase()}` })
        } else {
          unreadable.push({ path: rel, reason: real.reason })
        }
        continue
      }

      scannedFiles.add(rel)
      totalBytes += entry.size
      const classification = classifyFile(rel, { stateDir, sopDir })
      const ext = extname(rel.toLowerCase())
      const baseEntry = {
        path: rel,
        name: basename(rel),
        ext,
        category: classification.category,
        authority: classification.authority,
        purpose: classification.purpose,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        mtime: new Date(entry.mtimeMs).toISOString(),
        contentHash: null,
        hashBasis: 'metadata_only',
        hashSkippedReason: null,
        indexed: false,
        language: LANGUAGE_BY_EXT[ext] ?? (ext ? ext.slice(1) : 'unknown'),
        title: basename(rel),
        summary: null,
        contentFlags: [],
        references: [],
        brokenReferences: 0,
      }

      const textCandidate = isTextCandidate(rel, classification.category)
      const sizeEligible = textCandidate && entry.size <= limits.maxIndexFileBytes
      const prev = prevByPath.get(rel)
      const sameStat = prev && prev.size === entry.size && prev.mtimeMs === entry.mtimeMs
      let reused = false

      if (sameStat) {
        const prevMetadataReason = prev.hashBasis === 'metadata_only' ? prev.hashSkippedReason : null
        if (prev.hashBasis === 'content' && prev.indexed === true) {
          reused = true
        } else if (prev.hashBasis === 'metadata_only') {
          if (prevMetadataReason === 'log_metadata_only' || prevMetadataReason === 'not_text_candidate') {
            reused = true
          } else if (prevMetadataReason === 'over_maxIndexFileBytes' && entry.size > limits.maxIndexFileBytes) {
            reused = true
          }
        }
      }

      if (reused) {
        reusedEntries += 1
        baseEntry.contentHash = prev.contentHash ?? null
        baseEntry.hashBasis = prev.hashBasis
        baseEntry.hashSkippedReason = prev.hashSkippedReason ?? null
        baseEntry.indexed = prev.indexed === true
        baseEntry.language = prev.language ?? baseEntry.language
        baseEntry.title = prev.title ?? baseEntry.title
        baseEntry.summary = prev.summary ?? null
        baseEntry.contentFlags = Array.isArray(prev.contentFlags) ? [...prev.contentFlags] : []
        baseEntry.references = Array.isArray(prev.references) ? prev.references.map((r) => ({ ...r })) : []
      } else if (!textCandidate) {
        baseEntry.hashSkippedReason = classification.category === 'log' ? 'log_metadata_only' : 'not_text_candidate'
      } else if (entry.size > limits.maxIndexFileBytes) {
        baseEntry.hashSkippedReason = 'over_maxIndexFileBytes'
      } else if (contentBudgetExhausted || contentBytesRead + entry.size > limits.maxContentBytesPerRun) {
        contentBudgetExhausted = true
        baseEntry.hashSkippedReason = 'content_budget_exhausted'
      } else {
        try {
          const bytes = fs.readUserBytes(rel, { maxBytes: limits.maxIndexFileBytes })
          contentBytesRead += bytes.length
          contentFilesRead += 1
          const text = decodeIndexedText(bytes)
          baseEntry.contentHash = sha256(bytes)
          baseEntry.hashBasis = 'content'
          baseEntry.hashSkippedReason = null
          baseEntry.indexed = true
          const meta = extractContentMeta(text, rel)
          baseEntry.title = meta.title
          baseEntry.summary = meta.summary
          baseEntry.contentFlags = meta.contentFlags
          baseEntry.references = extractLocalReferences(text, rel)
        } catch (error) {
          if (error instanceof AssistantError && (error.code === 'FILE_TOO_LARGE' || error.code === 'NOT_FOUND')) {
            baseEntry.hashSkippedReason = error.code === 'FILE_TOO_LARGE' ? 'over_maxIndexFileBytes' : 'read_failed'
          } else {
            baseEntry.hashSkippedReason = 'read_failed'
          }
          unreadable.push({ path: rel, reason: error?.code ?? 'READ_FAILED' })
        }
      }

      files.push(baseEntry)
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  // Resolve references after the file/dir set is known.
  const references = []
  const referenceIssues = []
  const referenceIsExcluded = (rel) => isExcluded(rel, patterns, stateDir) || isNestedProjectPath(rel)
  const referenceStatus = (target) => {
    try {
      return fs.statusForReference(target, referenceIsExcluded).status
    } catch (error) {
      // One malformed reference must never abort the whole inventory scan.
      if (error instanceof AssistantError && (error.code === 'PATH_INVALID' || error.code === 'SCOPE_DENIED')) return 'unsafe'
      throw error
    }
  }
  for (const file of files) {
    for (const rawRef of file.references) {
      let target = null
      let status = 'missing'
      const resolved = resolveReferenceTarget(file.path, rawRef.target)
      if (resolved.outsideRoot) {
        status = 'outside_root'
        target = rawRef.target
      } else if (resolved.absolute) {
        let insideRoot = false
        try {
          target = fs.relative(resolved.target)
          insideRoot = true
        } catch {
          status = 'outside_root'
          target = rawRef.target
        }
        // Only stat/resolve an absolute target that actually lives inside the
        // project. An absolute reference to D:/SASWORK etc. is reported as
        // outside_root, never used as a reason to abort the whole map.
        if (insideRoot) {
          if (referenceIsExcluded(target)) status = 'excluded'
          else if (scannedFiles.has(target) || scannedDirs.has(target)) status = 'exists'
          else status = referenceStatus(target)
        }
      } else {
        target = resolved.target
        if (referenceIsExcluded(target)) status = 'excluded'
        else if (scannedFiles.has(target) || scannedDirs.has(target)) status = 'exists'
        else status = referenceStatus(target)
      }
      const item = {
        from: file.path,
        line: rawRef.line,
        kind: rawRef.kind,
        raw: rawRef.target,
        target,
        status,
      }
      references.push(item)
      if (['missing', 'outside_root', 'unsafe', 'link'].includes(status)) referenceIssues.push(item)
    }
  }
  for (const file of files) {
    file.brokenReferences = references.filter((ref) => ref.from === file.path && ['missing', 'outside_root', 'unsafe', 'link'].includes(ref.status)).length
  }
  references.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.line - b.line || (a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0)))

  // Key canonical file health.
  const byLowerPath = new Map(files.map((entry) => [entry.path.toLowerCase(), entry]))
  const healthFor = (expected) => {
    const entry = byLowerPath.get(expected.toLowerCase())
    if (!entry) return { path: expected, actualPath: null, status: 'missing' }
    let status = 'present'
    if (entry.contentFlags.includes('empty')) status = 'empty'
    else if (entry.contentFlags.includes('placeholder')) status = 'placeholder'
    return { path: expected, actualPath: entry.path, status, indexed: entry.indexed }
  }
  const requiredHealth = REQUIRED_CANONICAL_FILES.map(healthFor)
  const optionalHealth = OPTIONAL_CANONICAL_FILES.map(healthFor)
  const health = {
    required: requiredHealth,
    optional: optionalHealth,
    missing: requiredHealth.filter((item) => item.status === 'missing').map((item) => item.path),
    empty: [...requiredHealth, ...optionalHealth].filter((item) => item.status === 'empty').map((item) => item.actualPath ?? item.path),
    placeholder: [...requiredHealth, ...optionalHealth].filter((item) => item.status === 'placeholder').map((item) => item.actualPath ?? item.path),
    stale: [],
    referenceIssues,
  }
  const handoff = byLowerPath.get('handoff.md')
  if (handoff) {
    const ageMs = now.getTime() - handoff.mtimeMs
    const ageDays = ageMs / 86400000
    if (ageDays > HANDOFF_STALE_DAYS) {
      health.stale.push({
        path: handoff.path,
        reason: `handoff_older_than_${HANDOFF_STALE_DAYS}_days`,
        ageDays: Math.round(ageDays * 10) / 10,
        mtime: handoff.mtime,
      })
    }
  }

  // Missing detection only when enumeration completed and directories were readable.
  const canAssertMissing = !filesTruncated && unreadableDirectories === 0
  if (canAssertMissing) {
    for (const [oldPath, oldEntry] of prevByPath) {
      if (scannedFiles.has(oldPath)) continue
      if (isExcluded(oldPath, patterns, stateDir) || isNestedProjectPath(oldPath)) continue
      missing.push({ ...oldEntry, missing: true, missingSince: now.toISOString() })
    }
    missing.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }

  const warnings = []
  if (health.missing.length > 0) warnings.push(`关键权威文件缺失：${health.missing.join('、')}（只提示，不自动创建）`)
  if (health.empty.length > 0) warnings.push(`关键权威文件为空：${health.empty.join('、')}`)
  if (health.placeholder.length > 0) warnings.push(`关键权威文件疑似占位：${health.placeholder.join('、')}`)
  for (const stale of health.stale) warnings.push(`${stale.path} 已 ${stale.ageDays} 天未更新（>${HANDOFF_STALE_DAYS} 天，疑似过期）`)
  if (filesTruncated) warnings.push(`达到 scan.maxFiles=${limits.maxFiles} 上限，枚举已截断；未做 missing 判定。`)
  if (contentBudgetExhausted) warnings.push(`达到 scan.maxContentBytesPerRun=${limits.maxContentBytesPerRun} 上限；部分文件仅保留元数据。`)
  if (skippedLinks.length > 0) warnings.push(`跳过 ${skippedLinks.length} 个符号链接/联接点（不跟随）。`)
  if (excludedNestedProjectPaths.size > 0) warnings.push(`整棵排除 ${excludedNestedProjectPaths.size} 个嵌套注册项目根（不读取/不哈希）：${[...excludedNestedProjectPaths].sort().join('、')}。`)
  if (unreadable.length > 0) warnings.push(`有 ${unreadable.length} 个条目无法读取，详见报告。`)
  if (referenceIssues.length > 0) warnings.push(`发现 ${referenceIssues.length} 条可疑/失效本地引用，详见报告（不自动修改文档）。`)
  if (missing.length > 0) warnings.push(`上一次地图中有 ${missing.length} 个文件本次缺失（未删除任何文件，仅标记 missing）。`)

  const stats = {
    entriesScanned,
    files: files.length,
    directories: Math.max(0, scannedDirs.size - 1),
    totalBytes,
    indexedFiles: files.filter((entry) => entry.indexed).length,
    contentFilesRead,
    contentBytesRead,
    reusedEntries,
    metadataOnlyFiles: files.filter((entry) => !entry.indexed).length,
    excludedDirectories,
    excludedFiles,
    excludedNestedProjects: excludedNestedProjectPaths.size,
    skippedLinks: skippedLinks.length,
    unreadableEntries: unreadable.length,
    missingCount: missing.length,
    brokenReferences: references.filter((item) => item.status === 'missing').length,
    referenceIssues: referenceIssues.length,
    filesTruncated,
    contentBudgetExhausted,
    durationMs: Date.now() - startedAtMs,
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    kind: 'file-index',
    generatedAt: now.toISOString(),
    projectId: project.projectId,
    root: project.root,
    projectName: project.name ?? basename(project.root),
    mode: config.mode,
    limits,
    exclude: [...patterns],
    stateArea: {
      path: stateDir,
      category: 'derived',
      authority: false,
      excludedFromScan: true,
      note: '插件派生/状态区；不是权威，不参与文件地图扫描与知识抽取。',
    },
    excludedNestedProjects: [...excludedNestedProjectPaths].sort(),
    stats,
    files,
    missing,
    references,
    health,
    warnings,
    skippedLinks,
    unreadable,
    skipped,
  }
}

/** Render the human-readable map under `<stateDir>/reports/file-map.md`. */
export function renderFileMapMarkdown(index) {
  const { stats } = index
  const lines = []
  lines.push(`# 项目文件地图：${index.projectName}`)
  lines.push('')
  lines.push('> 本报告是插件派生物，不是权威；只读盘点，不移动、不改名、不删除、不创建用户文件。规则与口径以项目权威原文为准。')
  lines.push('')
  lines.push(`- 生成时间：${index.generatedAt}`)
  lines.push(`- 项目 ID：${mdCode(index.projectId)}`)
  lines.push(`- 项目根：${mdCode(index.root)}`)
  lines.push(`- 数据模式：${index.mode}`)
  lines.push(`- 文件：${stats.files} 个（已读内容 ${stats.indexedFiles} 个，仅元数据 ${stats.metadataOnlyFiles} 个）；总大小 ${formatBytes(stats.totalBytes)}`)
  lines.push(`- 本次读取：${stats.contentFilesRead} 个文件 / ${formatBytes(stats.contentBytesRead)}；复用缓存 ${stats.reusedEntries} 个`)
  lines.push(`- 枚举：条目 ${stats.entriesScanned}/${index.limits.maxFiles}；文件枚举截断：${stats.filesTruncated ? '是' : '否'}；内容预算耗尽：${stats.contentBudgetExhausted ? '是' : '否'}`)
  lines.push(`- 限制：maxFiles=${index.limits.maxFiles}，maxIndexFileBytes=${index.limits.maxIndexFileBytes}，maxContentBytesPerRun=${index.limits.maxContentBytesPerRun}，followSymlinks=${index.limits.followSymlinks}`)
  lines.push('')
  lines.push('## 关键权威文件')
  lines.push('')
  lines.push('| 预期路径 | 实际路径 | 状态 | 已读内容 | 大小 | 修改时间（UTC） | 内容哈希 | 标题 |')
  lines.push('|---|---|---|---|---|---|---|---|')
  const fileByLower = new Map(index.files.map((entry) => [entry.path.toLowerCase(), entry]))
  for (const item of [...index.health.required, ...index.health.optional]) {
    const entry = fileByLower.get(item.path.toLowerCase())
    lines.push(`| ${mdCode(item.path)} | ${entry ? mdCode(entry.path) : '—'} | ${item.status} | ${entry ? (entry.indexed ? '是' : '否') : '—'} | ${entry ? formatBytes(entry.size) : '—'} | ${entry ? formatUtc(entry.mtime) : '—'} | ${entry ? hashCell(entry) : '—'} | ${entry ? mdCell(entry.title) : '—'} |`)
  }
  lines.push('')
  if (index.health.missing.length > 0) lines.push(`- 缺失：${index.health.missing.map((p) => mdCode(p)).join('、')}（插件不会自动创建；需要负责人决定是否初始化。）`)
  if (index.health.empty.length > 0) lines.push(`- 为空：${index.health.empty.map((p) => mdCode(p)).join('、')}`)
  if (index.health.placeholder.length > 0) lines.push(`- 疑似占位：${index.health.placeholder.map((p) => mdCode(p)).join('、')}`)
  for (const stale of index.health.stale) lines.push(`- 疑似过期：${mdCode(stale.path)} 已 ${stale.ageDays} 天未更新（>${HANDOFF_STALE_DAYS} 天）`)
  if (index.health.missing.length + index.health.empty.length + index.health.placeholder.length + index.health.stale.length === 0) lines.push('- 未发现缺失/空/占位/过期。')
  lines.push('')
  lines.push('## 文件地图')
  lines.push('')
  lines.push('| 路径 | 类别 | 用途/说明 | 大小 | 修改时间（UTC） | 内容哈希 | 标题 / 摘要 | 引用 |')
  lines.push('|---|---|---|---|---|---|---|---|')
  const categoryOrder = ['canonical', 'source', 'template', 'output', 'log', 'archive', 'unknown', 'derived']
  const sorted = [...index.files].sort((a, b) => {
    const ca = categoryOrder.indexOf(a.category)
    const cb = categoryOrder.indexOf(b.category)
    if (ca !== cb) return ca - cb
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
  for (const entry of sorted) {
    const title = entry.summary ? `${entry.title} — ${entry.summary}` : entry.title
    lines.push(`| ${mdCode(entry.path)} | ${entry.category} | ${mdCell(entry.purpose)} | ${formatBytes(entry.size)} | ${formatUtc(entry.mtime)} | ${hashCell(entry)} | ${mdCell(title)} | ${entry.brokenReferences > 0 ? `${entry.brokenReferences} 条异常` : (entry.references.length > 0 ? `${entry.references.length} 条` : '—')} |`)
  }
  lines.push('')
  lines.push('## 本地引用核对')
  lines.push('')
  if (index.references.length === 0) {
    lines.push('未发现本地引用（只识别 Markdown 链接与代码片段中的保守路径；外链、锚点、模板/通配符忽略）。')
  } else {
    lines.push('| 来源（行） | 目标 | 方式 | 状态 |')
    lines.push('|---|---|---|---|')
    for (const ref of index.references) {
      lines.push(`| ${mdCode(ref.from)}:${ref.line} | ${mdCode(ref.target ?? ref.raw)} | ${ref.kind} | ${ref.status} |`)
    }
    if (index.health.referenceIssues.length > 0) {
      lines.push('')
      lines.push(`- 需复核：${index.health.referenceIssues.length} 条（missing/outside_root/unsafe/link）。只报告，不修改文档。`)
    }
  }
  lines.push('')
  lines.push('## 缺失（上次地图有、本次无）')
  lines.push('')
  if (index.missing.length === 0) {
    lines.push(stats.filesTruncated || index.unreadable.some((item) => item.reason === 'READ_FAILED')
      ? '本次扫描未完整覆盖或存在不可读目录，未做 missing 判定。'
      : '无。')
  } else {
    lines.push('| 路径 | 上次类别 | 上次大小 | 上次修改时间（UTC） | 标记时间 |')
    lines.push('|---|---|---|---|---|')
    for (const entry of index.missing) {
      lines.push(`| ${mdCode(entry.path)} | ${entry.category ?? '—'} | ${formatBytes(entry.size)} | ${formatUtc(entry.mtime)} | ${entry.missingSince ?? '—'} |`)
    }
    lines.push('')
    lines.push('> 仅标记 missing；没有删除/移动任何用户文件。')
  }
  lines.push('')
  lines.push('## 排除、跳过与截断')
  lines.push('')
  lines.push(`- 排除规则：${index.exclude.map((p) => mdCode(p)).join('、')}`)
  lines.push(`- 本次排除：目录 ${stats.excludedDirectories} 个，文件 ${stats.excludedFiles} 个（不读取、不计入地图）。`)
  if ((index.excludedNestedProjects ?? []).length > 0) {
    lines.push(`- 嵌套注册项目（整棵排除，不读取/不哈希）：${index.excludedNestedProjects.map((p) => mdCode(p)).join('、')}（由宿主登记索引识别；不是本项目的资料）。`)
  }
  lines.push(`- 跳过链接/联接点：${stats.skippedLinks} 个${stats.skippedLinks > 0 ? '：' + index.skippedLinks.slice(0, 50).map((item) => `${mdCode(item.path)}（${item.reason}）`).join('、') + (stats.skippedLinks > 50 ? ' …' : '') : ''}`)
  if (index.unreadable.length > 0) {
    lines.push(`- 无法读取：${index.unreadable.length} 个${index.unreadable.length > 0 ? '：' + index.unreadable.slice(0, 50).map((item) => `${mdCode(item.path)}（${item.reason}）`).join('、') : ''}`)
  } else {
    lines.push('- 无法读取：0 个。')
  }
  if (stats.filesTruncated) lines.push(`- **截断**：达到 maxFiles=${index.limits.maxFiles}，后续条目未扫描；见审计/报告，不静默丢弃。`)
  if (stats.contentBudgetExhausted) lines.push(`- **内容预算耗尽**：达到 maxContentBytesPerRun=${index.limits.maxContentBytesPerRun}，后续文件仅保留元数据。`)
  if (stats.filesTruncated && index.unreadable.length > 0) {
    // separate statement keeps the two causes unambiguous
    lines.push('- 存在不可读条目与枚举截断；missing 判定已保守跳过。')
  }
  lines.push('')
  lines.push('## 插件状态区（派生，不是权威）')
  lines.push('')
  lines.push(`- 路径：${mdCode(index.stateArea.path)}（${index.stateArea.note}）`)
  lines.push('- 该目录已被默认排除，不进入本文件地图、不参与权威知识抽取；其中索引/报告/审计由插件维护，删除缓存可重建，审计与决定记录不可重建。')
  lines.push('- 权威文件的任何改动只能由负责人通过审批路径批准；本切片不提供任何权威写入。')
  lines.push('')
  if (index.warnings.length > 0) {
    lines.push('## 提示（只报告，不自动修复）')
    lines.push('')
    for (const warning of index.warnings) lines.push(`- ${warning}`)
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}
