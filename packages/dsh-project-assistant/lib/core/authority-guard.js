/**
 * D-042 path guard for ordinary file-mutation tools.
 *
 * This is a DSH tool-pipeline policy, not an OS boundary. It only inspects the
 * parsed arguments of the local `write`, `edit` and `apply_patch` tools and
 * denies targets that are authoritative files/SOPs of a currently registered
 * project. Shell, terminal, code-run and arbitrary plugin tools are outside
 * this guard; DSH's session read-only mode remains the broader containment.
 */
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isInsidePath, toPosix } from './project-fs.js'

export const PROJECT_AUTHORITY_GUARD_CODE = 'PROJECT_AUTHORITY_WRITE_DENIED'
export const AUTHORITY_GUARD_TOOL_NAMES = Object.freeze(['write', 'edit', 'apply_patch'])

const PROTECTED_FILES = new Set(['decisions.md', 'handoff.md', 'todo.md'])
const PROTECTED_DIR = 'docs/SOP'
const PATCH_BEGIN = '*** Begin Patch'
const PATCH_END = '*** End Patch'
const PATCH_EOF = '*** End of File'
const PATCH_MOVE = '*** Move to: '
const PATCH_ADD = '*** Add File: '
const PATCH_DELETE = '*** Delete File: '
const PATCH_UPDATE = '*** Update File: '
const WHITE_SPACE = /\p{White_Space}/u

function trimStart(value) {
  let start = 0
  while (start < value.length && WHITE_SPACE.test(value.charAt(start))) start++
  return value.slice(start)
}

function trimEnd(value) {
  let end = value.length
  while (end > 0 && WHITE_SPACE.test(value.charAt(end - 1))) end--
  return value.slice(0, end)
}

function trimUnicode(value) {
  return trimEnd(trimStart(value))
}

function guardedMutationTargets(exec) {
  const name = exec?.name
  const args = exec?.arguments
  if (name === 'write' || name === 'edit') {
    const target = args?.file_path
    return typeof target === 'string' && target !== '' ? [{ tool: name, path: target }] : []
  }
  if (name === 'apply_patch') {
    const input = args?.input
    return typeof input === 'string'
      ? extractApplyPatchTargets(input).map((item) => ({ tool: name, ...item }))
      : []
  }
  return []
}

/**
 * Extract every path touched by a DSH/Codex-style apply_patch payload.
 * It mirrors the installed rc.3 parser's header states closely enough that
 * content lines in a hunk are not mistaken for file headers. Malformed patches
 * yield no targets here and are rejected by the real tool parser before write.
 */
export function extractApplyPatchTargets(patch) {
  if (typeof patch !== 'string') return []
  const trimmed = trimUnicode(patch)
  if (trimmed === '') return []
  let lines = trimmed.split(/\r?\n/u)
  const first = lines[0]
  const last = lines[lines.length - 1]
  if (['<<EOF', "<<'EOF'", '<<"EOF"'].includes(first) && last.endsWith('EOF') && lines.length >= 4) {
    lines = lines.slice(1, -1)
  }
  if (lines.length < 2) return []
  if (trimUnicode(lines[0]) !== PATCH_BEGIN || trimUnicode(lines[lines.length - 1]) !== PATCH_END) return []
  lines = lines.map((line, index) => (index < lines.length - 1 ? line.replace(/\r$/u, '') : line))

  const targets = []
  let current = null
  let ended = false
  for (let index = 1; index < lines.length; index += 1) {
    const raw = lines[index]
    const isLast = index === lines.length - 1
    if (ended) break
    const header = current?.kind === 'update' && !isLast ? trimEnd(raw) : trimUnicode(raw)
    if (header === PATCH_END) {
      ended = true
      continue
    }
    if (header.startsWith(PATCH_ADD)) {
      current = { kind: 'add' }
      targets.push({ path: header.slice(PATCH_ADD.length), op: 'add' })
      continue
    }
    if (header.startsWith(PATCH_DELETE)) {
      current = { kind: 'delete' }
      targets.push({ path: header.slice(PATCH_DELETE.length), op: 'delete' })
      continue
    }
    if (header.startsWith(PATCH_UPDATE)) {
      current = { kind: 'update', hasHunk: false, hasMove: false }
      targets.push({ path: header.slice(PATCH_UPDATE.length), op: 'update' })
      continue
    }
    if (current?.kind === 'add') {
      if (raw.startsWith('+')) continue
      break
    }
    if (current?.kind === 'update') {
      const text = trimEnd(raw)
      if (!current.hasHunk && !current.hasMove && text.startsWith(PATCH_MOVE)) {
        current.hasMove = true
        targets.push({ path: text.slice(PATCH_MOVE.length), op: 'move' })
        continue
      }
      if (text === '@@' || text.startsWith('@@ ')) {
        current.hasHunk = true
        continue
      }
      if (text === PATCH_EOF) continue
      const prefix = raw[0]
      if (raw === '' || prefix === ' ' || prefix === '+' || prefix === '-') {
        current.hasHunk = true
        continue
      }
      break
    }
    // Environment ID or an unexpected line makes the real parser reject the
    // patch. Stop collecting; the parser remains the authority on validity.
    break
  }
  return targets
}

/**
 * Resolve a model-supplied path to a canonical filesystem path. Existing
 * targets use realpath (symlinks/junctions follow to their real file); a
 * non-existing target canonicalizes its nearest existing ancestor and appends
 * the remaining lexical components. Dangling links and unexpected fs errors
 * fail closed rather than silently becoming a non-protected spelling.
 */
export function canonicalizeGuardPath(rawPath, cwd = process.cwd()) {
  if (typeof rawPath !== 'string' || rawPath === '' || rawPath.includes('\0')) {
    return { ok: false, reason: 'INVALID_PATH' }
  }
  let expanded = rawPath
  if (rawPath === '~') expanded = homedir()
  else if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) expanded = join(homedir(), rawPath.slice(2))
  let cursor
  try { cursor = resolve(cwd, expanded) } catch { return { ok: false, reason: 'INVALID_PATH' } }
  const tail = []
  for (let depth = 0; depth < 512; depth += 1) {
    try {
      const real = realpathSync.native(cursor)
      return { ok: true, path: tail.length === 0 ? real : join(real, ...tail.reverse()), existing: tail.length === 0 }
    } catch (error) {
      const code = error?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        try {
          if (lstatSync(cursor).isSymbolicLink()) return { ok: false, reason: 'DANGLING_LINK' }
        } catch { /* the path is absent; inspect its nearest existing ancestor below */ }
        const parent = dirname(cursor)
        if (parent === cursor) return { ok: false, reason: 'NO_EXISTING_ANCESTOR' }
        tail.push(basename(cursor))
        cursor = parent
        continue
      }
      return { ok: false, reason: typeof code === 'string' ? code : 'CANONICALIZE_FAILED' }
    }
  }
  return { ok: false, reason: 'PATH_TOO_DEEP' }
}

function relativePathForComparison(root, target) {
  const normalized = toPosix(relative(root, target))
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** Which guarded authority path (if any) a canonical target names in this project. */
export function protectedAuthorityPath(root, canonicalTarget) {
  if (!isInsidePath(root, canonicalTarget)) return null
  const rel = relativePathForComparison(root, canonicalTarget)
  if (PROTECTED_FILES.has(rel)) return rel
  const sopDir = process.platform === 'win32' ? PROTECTED_DIR.toLowerCase() : PROTECTED_DIR
  if (rel === sopDir || rel.startsWith(`${sopDir}/`)) return rel
  return null
}

function executionCwd(exec, workingDirectory) {
  try {
    if (exec?.agent?.session !== undefined && workingDirectory && typeof workingDirectory.get === 'function') {
      const committed = workingDirectory.get(exec.agent.session)
      if (typeof committed === 'string' && committed !== '') return committed
    }
  } catch { /* fall through to the session header / process cwd */ }
  const headerCwd = exec?.agent?.session?.header?.cwd
  return typeof headerCwd === 'string' && headerCwd !== '' ? headerCwd : process.cwd()
}

function denial(reason, extra = {}) {
  return {
    reason,
    info: { name: 'ProjectAuthorityGuardError', code: PROJECT_AUTHORITY_GUARD_CODE, ...extra },
  }
}

/**
 * Evaluate one tool execution for D-042. Returns undefined to allow or a
 * ToolGuardDenial-shaped object. The decision is monotonic: callers cannot
 * turn a returned denial back into permission.
 */
export function checkProjectAuthorityWrite(exec, { registry, workingDirectory } = {}) {
  const targets = guardedMutationTargets(exec)
  if (targets.length === 0) return undefined
  let entries
  try {
    entries = registry.list()
  } catch (error) {
    return denial(`项目助理写保护：无法读取已登记项目索引（${String(error?.code ?? 'REGISTRY_READ_FAILED')}），已拒绝 ${exec.name} 写入以免误改权威文件；请先修复项目登记索引。`)
  }
  if (!Array.isArray(entries) || entries.length === 0) return undefined

  const cwd = executionCwd(exec, workingDirectory)
  const roots = []
  for (const entry of entries) {
    if (typeof entry?.root !== 'string' || entry.root === '') continue
    const real = canonicalizeGuardPath(entry.root, cwd)
    if (real.ok) roots.push({ entry, root: real.path })
  }
  if (roots.length === 0) return undefined

  if (exec.host !== undefined && exec.host !== null) {
    const cwdReal = canonicalizeGuardPath(cwd, cwd)
    if (cwdReal.ok && roots.some(({ root }) => isInsidePath(root, cwdReal.path))) {
      return denial(`项目助理写保护：项目会话中的 ${exec.name} 指向非本机执行主机，无法校验权威文件路径，已拒绝。`, { tool: exec.name })
    }
    return undefined
  }

  for (const target of targets) {
    const real = canonicalizeGuardPath(target.path, cwd)
    if (!real.ok) {
      return denial(`项目助理写保护：无法可靠解析 ${exec.name} 的目标路径（${real.reason}），已拒绝该写入。`, { tool: exec.name })
    }
    for (const { entry, root } of roots) {
      const rel = protectedAuthorityPath(root, real.path)
      if (rel !== null) {
        return denial(`项目助理写保护：Worker 不能用 ${target.tool} 直接修改已登记项目的权威文件 ${rel}；请先生成待审提案，再由人类 /assistant approve 应用。`, { tool: target.tool, projectId: entry.projectId ?? null, target: rel })
      }
    }
  }
  return undefined
}

/** Build the synchronous ToolGuard registered by the Host adapter. */
export function createProjectAuthorityGuard({ registry, workingDirectory } = {}) {
  return (exec) => checkProjectAuthorityWrite(exec, { registry, workingDirectory })
}
