import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { AssistantError } from './errors.js'
import { normalizeStateDir } from './defaults.js'
import { atomicWriteFile, appendLineDurable } from './atomic.js'

export function toPosix(value) {
  return String(value).replaceAll('\\', '/')
}

export function stripTrailingSeparators(value) {
  const parsed = parse(value)
  if (value === parsed.root) return value
  return value.replace(/[\\/]+$/, '')
}

function comparisonKey(value) {
  const normalized = stripTrailingSeparators(resolve(value))
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * True when `candidate` is the same path as or a descendant of `root`.
 * Purely lexical; callers must canonicalize with realpath before trusting it
 * for a security decision. Case-insensitive on Windows.
 */
export function isInsidePath(root, candidate) {
  const rootKey = comparisonKey(root)
  const candidateKey = comparisonKey(candidate)
  if (rootKey === candidateKey) return true
  const rel = relative(rootKey, candidateKey)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export function samePath(a, b) {
  return comparisonKey(a) === comparisonKey(b)
}

/** Resolve a root argument to an existing directory's canonical real path. */
export function normalizeRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new AssistantError('ROOT_INVALID', '项目根必须是非空目录路径。')
  }
  let resolved
  try {
    resolved = resolve(root.trim())
  } catch {
    throw new AssistantError('ROOT_INVALID', `项目根路径无效：${root}`)
  }
  let real
  try {
    real = realpathSync.native(resolved)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new AssistantError('ROOT_NOT_FOUND', `项目根不存在：${resolved}`)
    }
    throw new AssistantError('ROOT_INVALID', `无法解析项目根 ${resolved}：${error?.message ?? error}`)
  }
  let stat
  try { stat = statSync(real) } catch (error) {
    throw new AssistantError('ROOT_INVALID', `无法读取项目根 ${real}：${error?.message ?? error}`)
  }
  if (!stat.isDirectory()) throw new AssistantError('ROOT_NOT_DIRECTORY', `项目根不是目录：${real}`)
  return stripTrailingSeparators(real)
}

function relativeInside(root, absolute) {
  if (!isInsidePath(root, absolute)) {
    throw new AssistantError('SCOPE_DENIED', `路径越出已注册项目根：${absolute}`)
  }
  const rel = relative(root, absolute)
  if (rel === '') return ''
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new AssistantError('SCOPE_DENIED', `路径越出已注册项目根：${absolute}`)
  }
  return toPosix(rel)
}

function safeReason(error, fallback = 'io_error') {
  return error && typeof error === 'object' && typeof error.code === 'string' ? error.code : fallback
}

/**
 * Project-scoped filesystem boundary.
 *
 * User files are read-only. The only write methods write inside
 * `<root>/<stateDir>/`; no method renames/moves/deletes a user file.
 */
export class ProjectFS {
  /**
   * @param {string} root canonical root (use ProjectFS.open for a raw path)
   * @param {string} [stateDir]
   */
  constructor(root, stateDir = '.dsh-assistant', { onDenied } = {}) {
    this.root = stripTrailingSeparators(root)
    this.stateDir = normalizeStateDir(stateDir)
    this.stateRoot = join(this.root, ...this.stateDir.split('/'))
    /** Optional adapter hook for audit-only "scope.denied" events. */
    this.onDenied = typeof onDenied === 'function' ? onDenied : undefined
  }

  static open(root, stateDir = '.dsh-assistant', options = {}) {
    return new ProjectFS(normalizeRoot(root), stateDir, options)
  }

  _denied(code, input, reason) {
    if (this.onDenied === undefined) return
    try {
      this.onDenied({
        code,
        target: typeof input === 'string' ? input.slice(0, 300) : String(input).slice(0, 300),
        reason,
      })
    } catch { /* audit must never turn a denial into a success or mask the original error */ }
  }

  /** Lexical absolute path for a root-relative or in-root absolute input. */
  resolveCandidate(input) {
    if (typeof input !== 'string' || input.trim() === '') {
      throw new AssistantError('PATH_INVALID', '路径必须是非空字符串。')
    }
    if (input.includes('\0')) throw new AssistantError('PATH_INVALID', '路径不能包含 NUL 字符。')
    const candidate = isAbsolute(input) ? resolve(input) : resolve(this.root, input)
    if (!isInsidePath(this.root, candidate)) {
      this._denied('SCOPE_DENIED', input, 'outside_root')
      throw new AssistantError('SCOPE_DENIED', `路径越出已注册项目根：${input}`)
    }
    return stripTrailingSeparators(candidate)
  }

  /** Root-relative POSIX path for an absolute path inside the root. */
  relative(absPath) {
    return relativeInside(this.root, resolve(absPath))
  }

  lexicalAbs(rel = '') {
    return this.resolveCandidate(rel === '' ? '.' : rel)
  }

  /**
   * Verify an existing path inside the root and reject any symlink/junction
   * component. The canonical real path must equal the lexical path (case
   * insensitive on Windows) and stay inside the root.
   * @returns {{ok: true, real: string} | {ok: false, reason: string}}
   */
  inspectReal(rel) {
    let candidate
    try { candidate = this.lexicalAbs(rel) } catch (error) {
      return { ok: false, reason: error instanceof AssistantError ? error.code : 'PATH_INVALID' }
    }
    let real
    try { real = realpathSync.native(candidate) } catch (error) {
      return { ok: false, reason: safeReason(error, 'NOT_FOUND') }
    }
    if (!isInsidePath(this.root, real)) return { ok: false, reason: 'OUTSIDE_ROOT' }
    if (comparisonKey(real) !== comparisonKey(candidate)) return { ok: false, reason: 'LINK_REDIRECT' }
    return { ok: true, real }
  }

  /**
   * Resolve a user path for a direct read: exists, inside root, no symlink or
   * junction component, not the state area.
   */
  resolveUserPath(input) {
    const candidate = this.resolveCandidate(input)
    const rel = relativeInside(this.root, candidate)
    if (rel === this.stateDir || rel.startsWith(`${this.stateDir}/`)) {
      this._denied('SCOPE_DENIED', input, 'state_area_read')
      throw new AssistantError('SCOPE_DENIED', '用户文件读取接口不能读取插件状态区；请使用状态区专用方法。')
    }
    let lstat
    try { lstat = lstatSync(candidate) } catch (error) {
      if (error && error.code === 'ENOENT') throw new AssistantError('NOT_FOUND', `文件不存在：${rel || '.'}`)
      throw new AssistantError('READ_FAILED', `无法读取 ${rel || '.'}：${error?.message ?? error}`)
    }
    if (lstat.isSymbolicLink()) {
      this._denied('LINK_DENIED', rel, 'symlink_or_junction')
      throw new AssistantError('LINK_DENIED', `拒绝跟随符号链接/联接点：${rel}`)
    }
    const inspected = this.inspectReal(rel)
    if (!inspected.ok) {
      if (inspected.reason === 'OUTSIDE_ROOT') {
        this._denied('SCOPE_DENIED', rel, 'real_path_outside_root')
        throw new AssistantError('SCOPE_DENIED', `链接真实目标越出项目根：${rel}`)
      }
      if (inspected.reason === 'LINK_REDIRECT') {
        this._denied('LINK_DENIED', rel, 'path_redirects_via_link')
        throw new AssistantError('LINK_DENIED', `路径经过符号链接/联接点：${rel}`)
      }
      throw new AssistantError('READ_FAILED', `无法解析路径 ${rel}：${inspected.reason}`)
    }
    return { abs: candidate, rel }
  }

  /** Read a bounded user file as bytes. Callers must not pass large-file sizes. */
  readUserBytes(input, { maxBytes = Infinity } = {}) {
    const { abs, rel } = this.resolveUserPath(input)
    const lstat = lstatSync(abs)
    if (!lstat.isFile()) throw new AssistantError('NOT_FILE', `不是普通文件：${rel}`)
    if (lstat.size > maxBytes) {
      throw new AssistantError('FILE_TOO_LARGE', `文件超过读取上限 ${maxBytes} 字节：${rel}（${lstat.size} 字节）`, { size: lstat.size, maxBytes })
    }
    try {
      return readFileSync(abs)
    } catch (error) {
      throw new AssistantError('READ_FAILED', `读取失败：${rel}：${error?.message ?? error}`)
    }
  }

  readUserText(input, { maxBytes = Infinity } = {}) {
    return this.readUserBytes(input, { maxBytes }).toString('utf8')
  }

  /**
   * List one directory under the root. lstat each entry; never follow links.
   * Returns sorted entries and their metadata. An entry whose lstat fails is
   * returned as kind `unreadable` so a scan can report it and continue.
   */
  readdir(rel = '') {
    const absDir = this.lexicalAbs(rel)
    const inspected = this.inspectReal(rel)
    if (!inspected.ok) {
      // Root may be a normalized real path, so its inspectReal should succeed.
      throw new AssistantError('READ_FAILED', `无法读取目录 ${rel || '.'}：${inspected.reason}`)
    }
    if (!statSync(inspected.real).isDirectory()) {
      throw new AssistantError('NOT_DIRECTORY', `不是目录：${rel || '.'}`)
    }
    let dirents
    try {
      dirents = readdirSync(absDir, { withFileTypes: true })
    } catch (error) {
      throw new AssistantError('READ_FAILED', `无法枚举目录 ${rel || '.'}：${error?.message ?? error}`)
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return dirents.map((dirent) => {
      const relPath = rel === '' ? dirent.name : `${rel}/${dirent.name}`
      const abs = join(absDir, dirent.name)
      let lstat
      try { lstat = lstatSync(abs) } catch (error) {
        return { name: dirent.name, path: relPath, kind: 'unreadable', reason: safeReason(error) }
      }
      let kind = 'other'
      // On Windows a directory junction is reported by dirent.isSymbolicLink()
      // while lstat() reports a directory; check both so junctions are never
      // mistaken for ordinary directories or "other".
      if (dirent.isSymbolicLink() || lstat.isSymbolicLink()) kind = 'link'
      else if (dirent.isDirectory() || lstat.isDirectory()) kind = 'dir'
      else if (dirent.isFile() || lstat.isFile()) kind = 'file'
      return {
        name: dirent.name,
        path: relPath,
        kind,
        size: lstat.size,
        mtimeMs: lstat.mtimeMs,
        isSymbolicLink: dirent.isSymbolicLink() || lstat.isSymbolicLink(),
      }
    })
  }

  /**
   * Safe existence/kind check for a reference target under the root.
   * Excluded paths are reported as `excluded` and are not touched on disk.
   */
  statusForReference(rel, isExcludedFn) {
    let candidate
    try {
      candidate = this.resolveCandidate(rel)
    } catch (error) {
      if (error instanceof AssistantError && (error.code === 'PATH_INVALID' || error.code === 'SCOPE_DENIED')) {
        return { status: 'unsafe', kind: null, reason: error.code }
      }
      throw error
    }
    const normalized = relativeInside(this.root, candidate)
    if (isExcludedFn(normalized)) return { status: 'excluded', kind: null }
    let lstat
    try { lstat = lstatSync(candidate) } catch (error) {
      if (error && error.code === 'ENOENT') return { status: 'missing', kind: null }
      return { status: 'unreadable', kind: null }
    }
    if (lstat.isSymbolicLink()) return { status: 'link', kind: 'link' }
    const inspected = this.inspectReal(normalized)
    if (!inspected.ok) return { status: 'unsafe', kind: null, reason: inspected.reason }
    if (lstat.isFile()) return { status: 'exists', kind: 'file' }
    if (lstat.isDirectory()) return { status: 'exists', kind: 'dir' }
    return { status: 'exists', kind: 'other' }
  }

  // ---- state area: the only writable area -------------------------------

  stateAbs(rel = '') {
    if (typeof rel !== 'string' || rel.includes('\0') || isAbsolute(rel)) {
      throw new AssistantError('STATE_PATH_INVALID', '状态文件路径必须是状态区内的相对路径。')
    }
    const normalized = toPosix(rel).replace(/^\.\/+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
    if (normalized.split('/').some((part) => part === '..' || part === '.')) {
      throw new AssistantError('STATE_PATH_INVALID', `状态文件路径不能越出状态区：${rel}`)
    }
    const target = normalized === '' ? this.stateRoot : join(this.stateRoot, ...normalized.split('/'))
    if (!isInsidePath(this.stateRoot, target)) {
      throw new AssistantError('STATE_PATH_INVALID', `状态文件路径越出状态区：${rel}`)
    }
    return target
  }

  /**
   * Create one child directory without following any pre-existing link or
   * junction. On Windows a junction's lstat() looks like a directory, so the
   * decisive check is `realpath(child) === child`: any redirection is refused
   * before we create anything beneath it.
   */
  _ensureChildDir(parentReal, name) {
    if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
      throw new AssistantError('STATE_DIR_UNSAFE', `状态目录含有非法路径段：${String(name)}`)
    }
    const child = join(parentReal, name)
    let prior = null
    try { prior = lstatSync(child) } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        throw new AssistantError('STATE_WRITE_FAILED', `无法检查状态目录 ${child}：${error?.message ?? error}`)
      }
    }
    if (prior === null) {
      try { mkdirSync(child) } catch (error) {
        if (!error || error.code !== 'EEXIST') {
          throw new AssistantError('STATE_WRITE_FAILED', `无法创建状态目录 ${child}：${error?.message ?? error}`)
        }
      }
    }
    let real
    try { real = realpathSync.native(child) } catch (error) {
      throw new AssistantError('STATE_DIR_UNSAFE', `无法解析状态目录 ${child}：${error?.message ?? error}`)
    }
    if (!isInsidePath(this.root, real) || !samePath(real, child)) {
      throw new AssistantError('STATE_DIR_UNSAFE', `状态目录路径经过链接/联接点或指向项目外：${child}`)
    }
    let stat
    try { stat = statSync(real) } catch (error) {
      throw new AssistantError('STATE_WRITE_FAILED', `无法读取状态目录 ${child}：${error?.message ?? error}`)
    }
    if (!stat.isDirectory()) {
      throw new AssistantError('STATE_DIR_UNSAFE', `状态目录路径不是目录：${child}`)
    }
    return real
  }

  /**
   * Create/validate the state root and an optional subdirectory, one component
   * at a time. Never uses recursive mkdir through an unverified parent.
   */
  ensureStateDir(sub = '') {
    const normalizedSub = toPosix(sub).replace(/^\.\/+/, '').replace(/^\/+|\/+$/g, '')
    if (normalizedSub.split('/').some((part) => part === '..' || part === '.')) {
      throw new AssistantError('STATE_PATH_INVALID', `状态子目录不能越出状态区：${sub}`)
    }
    let current = this.root
    for (const part of this.stateDir.split('/')) current = this._ensureChildDir(current, part)
    const expectedStateRoot = stripTrailingSeparators(join(this.root, ...this.stateDir.split('/')))
    if (!samePath(current, expectedStateRoot)) {
      throw new AssistantError('STATE_DIR_UNSAFE', `状态目录真实路径与预期不一致：${this.stateDir}`)
    }
    const stateRoot = current
    if (normalizedSub !== '') {
      for (const part of normalizedSub.split('/')) {
        current = this._ensureChildDir(current, part)
        if (!isInsidePath(stateRoot, current)) {
          throw new AssistantError('STATE_DIR_UNSAFE', `状态子目录经过链接/联接点或越出状态区：${sub}`)
        }
      }
    }
    return current
  }

  stateExists(rel = '') {
    const target = this.stateAbs(rel)
    try {
      const parentRel = relativeInside(this.root, dirname(target))
      const inspected = this.inspectReal(parentRel)
      if (!inspected.ok) return false
      return statSync(target).isFile()
    } catch { return false }
  }

  readStateText(rel) {
    const target = this.stateAbs(rel)
    const relFromRoot = relativeInside(this.root, target)
    try {
      const parent = this.inspectReal(relativeInside(this.root, dirname(target)))
      if (!parent.ok) {
        if (parent.reason === 'ENOENT') throw new AssistantError('STATE_NOT_FOUND', `状态文件不存在：${relFromRoot}`)
        throw new AssistantError('STATE_DIR_UNSAFE', `状态路径不安全：${rel}`)
      }
      if (!isInsidePath(this.stateRoot, parent.real)) throw new AssistantError('STATE_DIR_UNSAFE', `状态路径越出状态区：${rel}`)
      const lstat = lstatSync(target)
      if (lstat.isSymbolicLink()) throw new AssistantError('STATE_DIR_UNSAFE', `状态文件是链接：${rel}`)
      return readFileSync(target, 'utf8')
    } catch (error) {
      if (error instanceof AssistantError) throw error
      if (error && error.code === 'ENOENT') throw new AssistantError('STATE_NOT_FOUND', `状态文件不存在：${relFromRoot}`)
      throw new AssistantError('STATE_READ_FAILED', `读取状态文件失败：${relFromRoot}：${error?.message ?? error}`)
    }
  }

  readStateJson(rel, fallback) {
    try {
      const text = this.readStateText(rel)
      return JSON.parse(text)
    } catch (error) {
      if (error instanceof AssistantError && error.code === 'STATE_NOT_FOUND' && arguments.length >= 2) return fallback
      if (error instanceof SyntaxError) throw new AssistantError('STATE_CORRUPT', `状态 JSON 损坏：${rel}`)
      throw error
    }
  }

  /** Read raw state bytes (used for backup verification; never a user file). */
  readStateBytes(rel) {
    const target = this.stateAbs(rel)
    const relFromRoot = relativeInside(this.root, target)
    try {
      const parent = this.inspectReal(relativeInside(this.root, dirname(target)))
      if (!parent.ok) {
        if (parent.reason === 'ENOENT') throw new AssistantError('STATE_NOT_FOUND', `状态文件不存在：${relFromRoot}`)
        throw new AssistantError('STATE_DIR_UNSAFE', `状态路径不安全：${rel}`)
      }
      if (!isInsidePath(this.stateRoot, parent.real)) throw new AssistantError('STATE_DIR_UNSAFE', `状态路径越出状态区：${rel}`)
      const lstat = lstatSync(target)
      if (lstat.isSymbolicLink() || !lstat.isFile()) throw new AssistantError('STATE_DIR_UNSAFE', `状态文件不是常规文件：${rel}`)
      return readFileSync(target)
    } catch (error) {
      if (error instanceof AssistantError) throw error
      if (error && error.code === 'ENOENT') throw new AssistantError('STATE_NOT_FOUND', `状态文件不存在：${relFromRoot}`)
      throw new AssistantError('STATE_READ_FAILED', `读取状态文件失败：${relFromRoot}：${error?.message ?? error}`)
    }
  }

  writeStateText(rel, text) {
    const target = this.stateAbs(rel)
    let normalized = toPosix(rel).replace(/^\/+/, '')
    const parent = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : ''
    this.ensureStateDir(parent)
    const parentReal = this.inspectReal(relativeInside(this.root, dirname(target)))
    if (!parentReal.ok || !isInsidePath(this.stateRoot, parentReal.real)) {
      throw new AssistantError('STATE_DIR_UNSAFE', `状态文件父目录不安全：${rel}`)
    }
    try {
      atomicWriteFile(target, text)
    } catch (error) {
      throw new AssistantError('STATE_WRITE_FAILED', `写入状态文件失败：${rel}：${error?.message ?? error}`)
    }
    return target
  }

  /** Atomically write raw bytes inside the state area (backups etc.). */
  writeStateBytes(rel, bytes) {
    const target = this.stateAbs(rel)
    const normalized = toPosix(rel).replace(/^\/+/, '')
    const parent = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : ''
    this.ensureStateDir(parent)
    const parentReal = this.inspectReal(relativeInside(this.root, dirname(target)))
    if (!parentReal.ok || !isInsidePath(this.stateRoot, parentReal.real)) {
      throw new AssistantError('STATE_DIR_UNSAFE', `状态文件父目录不安全：${rel}`)
    }
    try { atomicWriteFile(target, bytes) } catch (error) {
      throw new AssistantError('STATE_WRITE_FAILED', `写入状态文件失败：${rel}：${error?.message ?? error}`)
    }
    return target
  }

  /** Create a raw-byte state file only if absent (unique backups). */
  createStateBytesExclusive(rel, bytes) {
    const target = this.stateAbs(rel)
    const normalized = toPosix(rel).replace(/^\/+/, '')
    const parent = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : ''
    this.ensureStateDir(parent)
    const parentReal = this.inspectReal(relativeInside(this.root, dirname(target)))
    if (!parentReal.ok || !isInsidePath(this.stateRoot, parentReal.real)) {
      throw new AssistantError('STATE_DIR_UNSAFE', `状态文件父目录不安全：${rel}`)
    }
    let fd
    try {
      fd = openSync(target, 'wx', 0o600)
      writeSync(fd, bytes)
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd) } catch { /* best effort */ } }
      if (error && error.code === 'EEXIST') throw new AssistantError('STATE_EXISTS', `状态文件已存在：${rel}`)
      throw new AssistantError('STATE_WRITE_FAILED', `独占创建状态文件失败：${rel}：${error?.message ?? error}`)
    }
    return target
  }

  /**
   * S4 human-approval-only guarded write. The caller is the approval runner;
   * no Worker tool or automatic path may call this. Existing target must be a
   * regular, non-link, in-root user file (never the state area).
   */
  writeUserBytesAtomic(input, bytes) {
    const { abs, rel } = this.resolveUserPath(input)
    let st
    try { st = lstatSync(abs) } catch (error) {
      throw new AssistantError('WRITE_FAILED', `目标不可写：${rel}：${error?.message ?? error}`)
    }
    if (st.isSymbolicLink() || !st.isFile()) throw new AssistantError('LINK_DENIED', `拒绝写入非常规/链接目标：${rel}`)
    try {
      atomicWriteFile(abs, bytes)
    } catch (error) {
      throw new AssistantError('WRITE_FAILED', `原子写入目标失败：${rel}：${error?.message ?? error}`)
    }
    return { abs, rel }
  }

  /**
   * S5 human-approval-only helper for creating a NEW canonical SOP file.
   * Parent directories must be absent or real in-root directories; the file
   * itself is created exclusively, written with fsync, and verified by read-back
   * before the caller marks the proposal applied.
   */
  writeUserNewBytesAtomic(input, bytes) {
    const candidate = this.resolveCandidate(input)
    const rel = relativeInside(this.root, candidate)
    if (rel === '' || rel === this.stateDir || rel.startsWith(`${this.stateDir}/`)) {
      this._denied('SCOPE_DENIED', input, 'state_area_or_root_write')
      throw new AssistantError('SCOPE_DENIED', '新建文件接口不能写项目根/状态区。')
    }
    const segments = rel.split('/')
    let current = this.root
    for (const segment of segments.slice(0, -1)) {
      current = join(current, segment)
      let stat = null
      try { stat = lstatSync(current) } catch (error) {
        if (error?.code !== 'ENOENT') throw new AssistantError('WRITE_FAILED', `无法检查父目录 ${rel}：${error?.message ?? error}`)
      }
      if (stat === null) {
        try { mkdirSync(current) } catch (error) {
          if (error?.code !== 'EEXIST') throw new AssistantError('WRITE_FAILED', `无法创建父目录 ${rel}：${error?.message ?? error}`)
        }
        try { stat = lstatSync(current) } catch (error) { throw new AssistantError('WRITE_FAILED', `新建父目录后不可读 ${rel}：${error?.message ?? error}`) }
      }
      if (stat.isSymbolicLink()) {
        this._denied('LINK_DENIED', rel, 'symlink_or_junction')
        throw new AssistantError('LINK_DENIED', `拒绝经过符号链接/联接点写入：${rel}`)
      }
      if (!stat.isDirectory()) throw new AssistantError('WRITE_FAILED', `父路径不是目录：${rel}`)
      const inspected = this.inspectReal(relativeInside(this.root, current))
      if (!inspected.ok || !isInsidePath(this.root, inspected.real)) {
        this._denied('SCOPE_DENIED', rel, 'real_path_outside_root')
        throw new AssistantError('SCOPE_DENIED', `父目录真实路径越出项目根：${rel}`)
      }
    }
    try {
      const existing = lstatSync(candidate)
      if (existing.isSymbolicLink()) throw new AssistantError('LINK_DENIED', `拒绝写入链接目标：${rel}`)
      throw new AssistantError('TARGET_EXISTS', `目标文件已存在，拒绝覆盖：${rel}`)
    } catch (error) {
      if (error instanceof AssistantError) throw error
      if (error?.code !== 'ENOENT') throw new AssistantError('WRITE_FAILED', `无法检查目标 ${rel}：${error?.message ?? error}`)
    }
    let fd
    try {
      fd = openSync(candidate, 'wx', 0o644)
      writeSync(fd, bytes)
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd) } catch { /* best effort */ } }
      if (error?.code === 'EEXIST') throw new AssistantError('TARGET_EXISTS', `目标文件已存在，拒绝覆盖：${rel}`)
      throw new AssistantError('WRITE_FAILED', `新建文件失败：${rel}：${error?.message ?? error}`)
    }
    return { abs: candidate, rel }
  }

  /** Remove a just-created regular in-root user file (rollback only). */
  removeUserFile(input) {
    const { abs, rel } = this.resolveUserPath(input)
    try { unlinkSync(abs) } catch (error) {
      throw new AssistantError('DELETE_FAILED', `删除用户文件失败：${rel}：${error?.message ?? error}`)
    }
    return { rel }
  }

  writeStateJson(rel, value) {
    return this.writeStateText(rel, `${JSON.stringify(value, null, 2)}\n`)
  }

  appendStateText(rel, text) {
    const target = this.stateAbs(rel)
    const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
    this.ensureStateDir(parent)
    try {
      appendLineDurable(target, text)
    } catch (error) {
      throw new AssistantError('STATE_WRITE_FAILED', `追加状态文件失败：${rel}：${error?.message ?? error}`)
    }
    return target
  }

  /** Create a state file only if it does not already exist (lock files). */
  createStateTextExclusive(rel, text) {
    const target = this.stateAbs(rel)
    const normalized = toPosix(rel).replace(/^\/+/, '')
    const parent = normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : ''
    this.ensureStateDir(parent)
    const parentReal = this.inspectReal(relativeInside(this.root, dirname(target)))
    if (!parentReal.ok || !isInsidePath(this.stateRoot, parentReal.real)) {
      throw new AssistantError('STATE_DIR_UNSAFE', `状态文件父目录不安全：${rel}`)
    }
    let fd
    try {
      fd = openSync(target, 'wx', 0o600)
      writeSync(fd, text, null, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd) } catch { /* best effort */ } }
      if (error && error.code === 'EEXIST') throw new AssistantError('STATE_EXISTS', `状态文件已存在：${rel}`)
      throw new AssistantError('STATE_WRITE_FAILED', `独占创建状态文件失败：${rel}：${error?.message ?? error}`)
    }
    return target
  }

  /** Remove one state file (never a user file, never a link). */
  removeStateFile(rel) {
    const target = this.stateAbs(rel)
    const parentRel = relativeInside(this.root, dirname(target))
    const parent = this.inspectReal(parentRel)
    if (!parent.ok || !isInsidePath(this.stateRoot, parent.real)) {
      throw new AssistantError('STATE_DIR_UNSAFE', `状态路径不安全：${rel}`)
    }
    try {
      const st = lstatSync(target)
      if (st.isSymbolicLink() || !st.isFile()) throw new AssistantError('STATE_DIR_UNSAFE', `拒绝移除非常规状态文件：${rel}`)
      unlinkSync(target)
      return true
    } catch (error) {
      if (error instanceof AssistantError) throw error
      if (error && error.code === 'ENOENT') return false
      throw new AssistantError('STATE_WRITE_FAILED', `移除状态文件失败：${rel}：${error?.message ?? error}`)
    }
  }
}

/** Hash bytes / text with SHA-256, prefixed for auditability. */
export function sha256(data) {
  const hash = createHash('sha256')
  hash.update(data)
  return `sha256:${hash.digest('hex')}`
}
