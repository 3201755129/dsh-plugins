import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { AssistantError } from './errors.js'
import { MODES, normalizeStateDir, SCHEMA_VERSION } from './defaults.js'
import { atomicWriteFile } from './atomic.js'
import { isInsidePath, normalizeRoot, samePath, stripTrailingSeparators } from './project-fs.js'

/**
 * Resolve where the host-level, rebuildable registry cache lives.
 * Tests pass `registryFile` directly; the desktop host uses DSH_HOME.
 */
export function resolveRegistryFile({ registryFile, env = process.env, home = homedir() } = {}) {
  if (typeof registryFile === 'string' && registryFile.trim() !== '') {
    return resolve(registryFile)
  }
  const base = env.DSH_HOME && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME
    : join(home, '.dsh')
  return join(base, 'project-assistant', 'registry.json')
}

function validateEntry(raw, source) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AssistantError('REGISTRY_INVALID', `${source} 含有非对象项目条目。`)
  }
  const { projectId, root, stateDir, mode, name, createdAt, updatedAt } = raw
  if (typeof projectId !== 'string' || projectId.trim() === '') {
    throw new AssistantError('REGISTRY_INVALID', `${source} 条目的 projectId 无效。`)
  }
  if (typeof root !== 'string' || !isAbsolute(root)) {
    throw new AssistantError('REGISTRY_INVALID', `${source} 条目的 root 必须是绝对路径。`)
  }
  let normalizedStateDir
  try { normalizedStateDir = normalizeStateDir(stateDir) } catch (error) {
    throw new AssistantError('REGISTRY_INVALID', `${source} 条目 ${projectId} 的 stateDir 无效：${error.message}`)
  }
  if (!MODES.includes(mode)) {
    throw new AssistantError('REGISTRY_INVALID', `${source} 条目 ${projectId} 的 mode 无效：${String(mode)}`)
  }
  return {
    projectId,
    root: stripTrailingSeparators(root),
    stateDir: normalizedStateDir,
    mode,
    name: typeof name === 'string' && name !== '' ? name : (root.split(/[\\/]/).filter(Boolean).at(-1) ?? 'project'),
    createdAt: typeof createdAt === 'string' ? createdAt : null,
    updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
  }
}

function cloneEntry(entry) {
  return { ...entry }
}

/**
 * Durable host-level index of explicitly registered projects.
 *
 * The per-project `<stateDir>/project.json` is the registration truth; this
 * index is a location cache so commands can resolve a cwd without scanning
 * the disk. It stores only identity/location metadata, never project content.
 */
export class ProjectRegistry {
  constructor({ registryFile, clock = () => new Date() }) {
    if (typeof registryFile !== 'string' || registryFile.trim() === '') {
      throw new AssistantError('REGISTRY_INVALID', 'registryFile 不能为空。')
    }
    this.registryFile = resolve(registryFile)
    this.clock = clock
  }

  _empty() {
    return { schemaVersion: SCHEMA_VERSION, projects: [] }
  }

  readRegistry() {
    if (!existsSync(this.registryFile)) return this._empty()
    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.registryFile, 'utf8'))
    } catch (error) {
      throw new AssistantError('REGISTRY_CORRUPT', `项目登记索引损坏或无法读取：${this.registryFile}（${error?.message ?? error}）`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AssistantError('REGISTRY_INVALID', '项目登记索引必须是 JSON 对象。')
    }
    if (parsed.schemaVersion !== SCHEMA_VERSION) {
      throw new AssistantError('REGISTRY_SCHEMA_UNSUPPORTED', `项目登记索引 schemaVersion=${String(parsed.schemaVersion)} 不受支持（当前 ${SCHEMA_VERSION}）。`)
    }
    if (!Array.isArray(parsed.projects)) {
      throw new AssistantError('REGISTRY_INVALID', '项目登记索引 projects 必须是数组。')
    }
    const projects = parsed.projects.map((entry) => validateEntry(entry, '项目登记索引'))
    const ids = new Set()
    const roots = []
    for (const entry of projects) {
      if (ids.has(entry.projectId)) throw new AssistantError('REGISTRY_INVALID', `项目登记索引存在重复 projectId：${entry.projectId}`)
      ids.add(entry.projectId)
      if (roots.some((root) => samePath(root, entry.root))) {
        throw new AssistantError('REGISTRY_INVALID', `项目登记索引存在重复 root：${entry.root}`)
      }
      roots.push(entry.root)
    }
    return { schemaVersion: SCHEMA_VERSION, projects }
  }

  writeRegistry(registry) {
    try {
      atomicWriteFile(this.registryFile, `${JSON.stringify({ ...registry, updatedAt: this.clock().toISOString() }, null, 2)}\n`)
    } catch (error) {
      throw new AssistantError('REGISTRY_WRITE_FAILED', `写入项目登记索引失败：${this.registryFile}（${error?.message ?? error}）`)
    }
  }

  list() {
    return this.readRegistry().projects.map(cloneEntry)
  }

  get(projectId) {
    const found = this.readRegistry().projects.find((entry) => entry.projectId === projectId)
    return found ? cloneEntry(found) : undefined
  }

  findByRoot(root) {
    let normalized
    try { normalized = normalizeRoot(root) } catch (error) {
      if (error instanceof AssistantError && error.code === 'ROOT_NOT_FOUND') return undefined
      throw error
    }
    const found = this.readRegistry().projects.find((entry) => samePath(entry.root, normalized))
    return found ? cloneEntry(found) : undefined
  }

  /**
   * Resolve a cwd to a registered project by longest-root containment.
   * Multiple nested registered roots are reported as ambiguous: the caller
   * must pass an explicit project id/path instead of auto-guessing.
   */
  resolveCwd(cwd) {
    const normalizedCwd = normalizeRoot(cwd)
    const candidates = this.readRegistry().projects
      .filter((entry) => isInsidePath(entry.root, normalizedCwd))
      .map(cloneEntry)
    if (candidates.length === 0) return { status: 'none', cwd: normalizedCwd }
    if (candidates.length > 1) return { status: 'ambiguous', cwd: normalizedCwd, candidates }
    return { status: 'ok', cwd: normalizedCwd, entry: candidates[0] }
  }

  /**
   * Resolve an explicit selector: exact project id first, otherwise a path
   * (relative to `cwd`) of a registered root. Basenames are never matched.
   * @returns {object | undefined}
   */
  resolveSelector(selector, { cwd } = {}) {
    if (typeof selector !== 'string' || selector.trim() === '') return undefined
    const byId = this.get(selector.trim())
    if (byId) return byId
    const base = cwd && typeof cwd === 'string' ? cwd : process.cwd()
    const candidate = isAbsolute(selector) ? selector : resolve(base, selector)
    try {
      const normalized = normalizeRoot(candidate)
      const found = this.readRegistry().projects.find((entry) => samePath(entry.root, normalized))
      return found ? cloneEntry(found) : undefined
    } catch (error) {
      if (error instanceof AssistantError && ['ROOT_NOT_FOUND', 'ROOT_NOT_DIRECTORY', 'ROOT_INVALID'].includes(error.code)) {
        return undefined
      }
      throw error
    }
  }

  /** Insert or update one entry atomically, rejecting identity collisions. */
  upsert(input) {
    const entry = validateEntry({ ...input, createdAt: input.createdAt ?? this.clock().toISOString() }, '待登记项目')
    const registry = this.readRegistry()
    const byId = registry.projects.find((item) => item.projectId === entry.projectId)
    if (byId && !samePath(byId.root, entry.root)) {
      throw new AssistantError('REGISTRY_CONFLICT', `projectId ${entry.projectId} 已登记到另一根目录：${byId.root}`)
    }
    const byRoot = registry.projects.find((item) => samePath(item.root, entry.root))
    if (byRoot && byRoot.projectId !== entry.projectId) {
      throw new AssistantError('REGISTRY_CONFLICT', `根目录 ${entry.root} 已登记为另一个项目 ${byRoot.projectId}；拒绝覆盖，请先人工核对。`)
    }
    const next = {
      ...entry,
      updatedAt: entry.updatedAt ?? this.clock().toISOString(),
    }
    if (byId) registry.projects = registry.projects.map((item) => (item.projectId === entry.projectId ? next : item))
    else registry.projects.push(next)
    this.writeRegistry(registry)
    return cloneEntry(next)
  }

  /** Remove one registration from the host index only (does not touch project files). */
  remove(projectId) {
    const registry = this.readRegistry()
    const before = registry.projects.length
    registry.projects = registry.projects.filter((entry) => entry.projectId !== projectId)
    if (registry.projects.length === before) return false
    this.writeRegistry(registry)
    return true
  }
}
