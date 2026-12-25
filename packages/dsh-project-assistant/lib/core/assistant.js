import { randomUUID } from 'node:crypto'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { AssistantError } from './errors.js'
import {
  MODES,
  SCHEMA_VERSION,
  normalizeConfig,
  normalizeStateDir,
  REQUIRED_CANONICAL_FILES,
  OPTIONAL_CANONICAL_FILES,
} from './defaults.js'
import { ProjectFS, isInsidePath, normalizeRoot, samePath, toPosix } from './project-fs.js'
import { ProjectRegistry, resolveRegistryFile } from './project-registry.js'
import { scanProject, renderFileMapMarkdown, formatBytes } from './inventory.js'
import { parseAssistantCommands, ASSISTANT_HELP } from './command-parser.js'
import { loadCanonicalSources } from './canonical-parser.js'
import { composeBrief, renderBriefReport } from './brief-composer.js'
import { createBriefUserMessage } from './brief-message.js'
import { runCloseJob, loadProposals, loadQuestionsState } from './close-runner.js'
import { describeAutoStatus } from './auto-consolidation.js'
import { listQuestions, resolveQuestion, renderQuestionList, renderResolveResult } from './questions.js'
import { runAudit } from './auditor.js'
import { lookupProject } from './lookup.js'
import { runSopDraft, runSopUpdate } from './sop-runner.js'
import { listSopSuggestions } from './sop-discovery.js'
import {
  inspectProposalTarget,
  listProposalSummaries,
  loadProposal,
  runApprove,
  runReject,
} from './approval-runner.js'
import { renderProposalMarkdown } from './close-protocol.js'

function nowIso(clock) {
  return clock().toISOString()
}

function projectRecord(raw, expectedRoot, where) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AssistantError('PROJECT_STATE_INVALID', `${where} project.json 必须是 JSON 对象。`)
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new AssistantError('PROJECT_STATE_UNSUPPORTED', `${where} project.json schemaVersion=${String(raw.schemaVersion)} 不受支持（当前 ${SCHEMA_VERSION}）。`)
  }
  if (typeof raw.projectId !== 'string' || raw.projectId.trim() === '') {
    throw new AssistantError('PROJECT_STATE_INVALID', `${where} project.json 缺少有效 projectId。`)
  }
  if (typeof raw.root !== 'string' || !samePath(raw.root, expectedRoot)) {
    throw new AssistantError('PROJECT_ROOT_MISMATCH', `${where} project.json 记录的根目录与当前位置不一致，拒绝复用/覆盖：${String(raw.root)}`)
  }
  const stateDir = raw.stateDir === undefined ? undefined : normalizeStateDir(raw.stateDir)
  return {
    ...raw,
    name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : basename(expectedRoot),
    stateDir,
    modeSource: typeof raw.modeSource === 'string' ? raw.modeSource : 'existing',
  }
}

function modeLabel(config, project) {
  if (project.modeSource === 'default') return '默认'
  if (project.modeSource === 'explicit') return '显式指定'
  return '沿用'
}

function glyph(status) {
  if (status === 'present') return '✓'
  if (status === 'missing') return '✗ 缺失'
  if (status === 'empty') return '空文件'
  if (status === 'placeholder') return '疑似占位'
  return status
}

function formatBytesSafe(value) {
  return formatBytes(value)
}

/**
 * Core orchestration for S1: project registration, bounded inventory, status.
 * Pure Node; no DSH imports. Adapters call `handleCommand` or the methods.
 */
export class AssistantService {
  /**
   * @param {{
   *   registryFile?: string,
   *   pluginDefaults?: Record<string, unknown>,
   *   clock?: () => Date,
   *   idFactory?: () => string,
   * }} [options]
   */
  constructor({ registryFile, pluginDefaults = {}, clock = () => new Date(), idFactory = () => randomUUID() } = {}) {
    this.registryFile = resolveRegistryFile({ registryFile })
    this.clock = clock
    this.idFactory = idFactory
    this.pluginDefaults = pluginDefaults ?? {}
    this.registry = new ProjectRegistry({ registryFile: this.registryFile, clock: this.clock })
  }

  _audit(fs, project, event, extra = {}) {
    const record = {
      ts: nowIso(this.clock),
      event,
      projectId: project.projectId,
      ...extra,
    }
    try {
      fs.appendStateText('audit/events.jsonl', JSON.stringify(record))
    } catch {
      // Audit failure must never be reported as a successful write; callers
      // that need a durable init/scan already depend on other state writes.
      // For denial logging, best effort is all we can do without masking the
      // original refusal.
    }
  }

  _attachDeniedAudit(fs, project) {
    fs.onDenied = (denial) => {
      try {
        fs.appendStateText('audit/events.jsonl', JSON.stringify({
          ts: nowIso(this.clock),
          event: 'scope.denied',
          projectId: project.projectId,
          ...denial,
        }))
      } catch { /* best effort never masks the original denial */ }
    }
  }

  _configForExisting(fs, entry) {
    const raw = fs.readStateJson('config.json', null)
    if (raw !== null) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AssistantError('CONFIG_INVALID', '项目 config.json 必须是 JSON 对象。')
      }
      if (raw.stateDir !== undefined && normalizeStateDir(raw.stateDir) !== entry.stateDir) {
        throw new AssistantError('CONFIG_STATE_DIR_MISMATCH', `config.json 的 stateDir=${String(raw.stateDir)} 与登记索引 ${entry.stateDir} 不一致；拒绝猜测。`)
      }
    }
    return normalizeConfig({ ...(raw ?? {}), stateDir: entry.stateDir }, { pluginDefaults: this.pluginDefaults })
  }

  _loadProject(entry) {
    const directory = `${entry.stateDir}`
    let fs = new ProjectFS(entry.root, directory)
    const raw = fs.readStateJson('project.json', null)
    if (raw === null) {
      throw new AssistantError('PROJECT_STATE_MISSING', `登记索引中的项目 ${entry.projectId} 缺少 ${entry.stateDir}/project.json；请重新运行 /assistant init <root> 恢复。`)
    }
    const project = projectRecord(raw, entry.root, entry.root)
    if (project.projectId !== entry.projectId) {
      throw new AssistantError('REGISTRY_STALE', `登记索引 projectId=${entry.projectId} 与项目内 project.json=${project.projectId} 不一致；请人工核对后重新 init。`)
    }
    if (project.stateDir !== undefined && project.stateDir !== directory) {
      throw new AssistantError('PROJECT_STATE_INVALID', `project.json 的 stateDir=${project.stateDir} 与所在目录 ${directory} 不一致。`)
    }
    project.stateDir = directory
    project.name = project.name || entry.name
    const config = this._configForExisting(fs, entry)
    fs = new ProjectFS(entry.root, directory)
    this._attachDeniedAudit(fs, project)
    return { fs, project, config }
  }

  _resolveEntry({ selector, cwd }) {
    const sessionCwd = cwd ?? process.cwd()
    if (selector !== null && selector !== undefined) {
      const entry = this.registry.resolveSelector(selector, { cwd: sessionCwd })
      if (!entry) {
        throw new AssistantError('PROJECT_NOT_FOUND', `未找到已注册项目：${selector}。可用 /assistant status 查看当前目录，或用 <root> / --project <id> 指定已注册项目。`)
      }
      return entry
    }
    const resolved = this.registry.resolveCwd(sessionCwd)
    if (resolved.status === 'none') return null
    if (resolved.status === 'ambiguous') {
      const list = resolved.candidates.map((item) => `${item.projectId}（${item.root}）`).join('；')
      throw new AssistantError('PROJECT_AMBIGUOUS', `当前目录同时落在多个已注册项目内，无法自动猜测：${list}。请用 --project <projectId> 或显式 <root> 指定。`)
    }
    return resolved.entry
  }

  _scanAndPersist({ fs, project, config, actor = 'human_command' }) {
    let previous = null
    const extraWarnings = []
    try {
      previous = fs.readStateJson('state/file-index.json', null)
    } catch (error) {
      if (error instanceof AssistantError && (error.code === 'STATE_CORRUPT' || error.code === 'STATE_READ_FAILED')) {
        extraWarnings.push('旧文件索引损坏或不可读，已忽略并按当前文件重建（不修改用户文件）。')
        this._audit(fs, project, 'state.index_corrupt', { file: 'state/file-index.json', code: error.code })
      } else {
        throw error
      }
    }
    if (previous !== null && previous.projectId !== project.projectId) {
      extraWarnings.push('旧文件索引属于另一个项目，已忽略并重建。')
      previous = null
    }
    // Project roots are registration boundaries. If another registered project
    // lies inside this one, exclude its whole subtree from this project's map
    // (FR-01): a parent must not hash/read a child's .git, node_modules or files.
    const excludedProjectRoots = []
    for (const entry of this.registry.list()) {
      if (entry.projectId === project.projectId || samePath(entry.root, project.root)) continue
      if (!isInsidePath(project.root, entry.root)) continue
      const rel = toPosix(relative(project.root, entry.root))
      if (rel !== '' && rel !== '..' && !rel.startsWith('../')) excludedProjectRoots.push(rel)
    }
    const index = scanProject({ fs, project, config, previousIndex: previous, now: this.clock(), excludedProjectRoots })
    if (extraWarnings.length > 0) index.warnings.unshift(...extraWarnings)
    const reportPath = `${config.stateDir}/reports/file-map.md`
    fs.writeStateText('reports/file-map.md', renderFileMapMarkdown(index))
    fs.writeStateJson('state/file-index.json', index)
    this._audit(fs, project, 'inventory.completed', {
      generatedAt: index.generatedAt,
      files: index.stats.files,
      indexedFiles: index.stats.indexedFiles,
      entriesScanned: index.stats.entriesScanned,
      contentBytesRead: index.stats.contentBytesRead,
      filesTruncated: index.stats.filesTruncated,
      contentBudgetExhausted: index.stats.contentBudgetExhausted,
      missing: index.stats.missingCount,
      referenceIssues: index.stats.referenceIssues,
      excludedNestedProjects: index.stats.excludedNestedProjects,
      actor,
    })
    return { index, reportPath }
  }

  /**
   * Explicit registration / configuration / first inventory.
   * Only state-area files and the host registry are written.
   */
  async initProject({ root = null, mode = null, stateDir = null, cwd, actor = 'human_command' } = {}) {
    if (mode !== null && mode !== undefined && !MODES.includes(mode)) {
      throw new AssistantError('CONFIG_INVALID', `mode 必须是 ${MODES.join(' 或 ')}，收到 ${JSON.stringify(mode)}。`)
    }
    const baseCwd = cwd ?? process.cwd()
    let rootInput
    if (root === null || root === undefined || root === '') rootInput = baseCwd
    else if (isAbsolute(root)) rootInput = root
    else rootInput = resolve(baseCwd, root)
    const rootReal = normalizeRoot(rootInput)
    const explicitStateDir = stateDir === null || stateDir === undefined ? null : normalizeStateDir(stateDir)

    let existingByRoot
    try {
      existingByRoot = this.registry.findByRoot(rootReal)
    } catch (error) {
      if (error instanceof AssistantError) throw error
      throw new AssistantError('REGISTRY_INVALID', `读取项目登记索引失败：${error?.message ?? error}`)
    }
    if (existingByRoot && explicitStateDir !== null && existingByRoot.stateDir !== explicitStateDir) {
      throw new AssistantError('STATE_DIR_CHANGE_UNSUPPORTED', `项目已登记 stateDir=${existingByRoot.stateDir}；S1 不支持直接改为 ${explicitStateDir}（会孤立旧状态），请人工迁移或保持原值。`)
    }
    let defaultStateDir
    try {
      defaultStateDir = normalizeConfig(this.pluginDefaults ?? {}).stateDir
    } catch (error) {
      throw error instanceof AssistantError ? error : new AssistantError('CONFIG_INVALID', `插件默认配置无效：${error?.message ?? error}`)
    }
    const chosenStateDir = explicitStateDir ?? existingByRoot?.stateDir ?? defaultStateDir

    let fs = new ProjectFS(rootReal, chosenStateDir)
    const existingRaw = fs.readStateJson('project.json', null)
    let existingProject = null
    if (existingRaw !== null) {
      existingProject = projectRecord(existingRaw, rootReal, rootReal)
      if (existingProject.stateDir !== undefined && existingProject.stateDir !== chosenStateDir) {
        throw new AssistantError('PROJECT_STATE_INVALID', `已有 project.json 的 stateDir=${existingProject.stateDir} 与本次目录 ${chosenStateDir} 不一致；拒绝覆盖。`)
      }
      if (existingByRoot && existingByRoot.projectId !== existingProject.projectId) {
        throw new AssistantError('REGISTRY_CONFLICT', `根目录已登记为 ${existingByRoot.projectId}，但 ${chosenStateDir}/project.json 是 ${existingProject.projectId}；拒绝覆盖，请人工核对。`)
      }
    }

    let existingConfigRaw = null
    try {
      existingConfigRaw = fs.readStateJson('config.json', null)
    } catch (error) {
      if (error instanceof AssistantError && error.code === 'STATE_NOT_FOUND') existingConfigRaw = null
      else throw error
    }
    if (existingConfigRaw !== null) {
      if (typeof existingConfigRaw !== 'object' || Array.isArray(existingConfigRaw)) {
        throw new AssistantError('CONFIG_INVALID', '项目 config.json 必须是 JSON 对象。')
      }
      if (existingConfigRaw.stateDir !== undefined && normalizeStateDir(existingConfigRaw.stateDir) !== chosenStateDir) {
        throw new AssistantError('CONFIG_STATE_DIR_MISMATCH', `config.json 的 stateDir=${String(existingConfigRaw.stateDir)} 与本次目录 ${chosenStateDir} 不一致；拒绝覆盖。`)
      }
    }

    const now = nowIso(this.clock)
    const created = existingProject === null && existingByRoot === undefined
    const recovered = existingProject === null && existingByRoot !== undefined
    let projectId
    if (existingProject) projectId = existingProject.projectId
    else if (existingByRoot) projectId = existingByRoot.projectId
    else {
      projectId = this.idFactory()
      if (typeof projectId !== 'string' || projectId.trim() === '') {
        throw new AssistantError('PROJECT_ID_INVALID', 'project id 生成失败。')
      }
    }
    if (existingConfigRaw === null && existingByRoot && existingProject === null && existingByRoot.projectId !== projectId) {
      throw new AssistantError('REGISTRY_CONFLICT', '恢复项目时登记索引与 projectId 不一致。')
    }

    const baseMode = mode ?? existingConfigRaw?.mode ?? existingByRoot?.mode ?? existingProject?.mode ?? 'strict'
    let config
    try {
      config = normalizeConfig({
        ...(existingConfigRaw ?? {}),
        mode: baseMode,
        stateDir: chosenStateDir,
      }, { pluginDefaults: this.pluginDefaults })
    } catch (error) {
      throw error instanceof AssistantError ? error : new AssistantError('CONFIG_INVALID', `项目配置无效：${error?.message ?? error}`)
    }
    const modeSource = mode !== null && mode !== undefined
      ? 'explicit'
      : (existingProject?.modeSource ?? (existingByRoot ? 'existing' : 'default'))

    const project = {
      schemaVersion: SCHEMA_VERSION,
      projectId,
      root: rootReal,
      name: existingProject?.name ?? existingByRoot?.name ?? basename(rootReal),
      stateDir: chosenStateDir,
      mode: config.mode,
      modeSource,
      createdAt: existingProject?.createdAt ?? existingByRoot?.createdAt ?? now,
      updatedAt: now,
    }
    fs = new ProjectFS(rootReal, chosenStateDir)
    this._attachDeniedAudit(fs, project)
    fs.ensureStateDir()
    fs.writeStateJson('project.json', project)
    fs.writeStateJson('config.json', config)
    this._audit(fs, project, created ? 'project.initialized' : (recovered ? 'project.recovered' : 'project.reinitialized'), {
      root: rootReal,
      mode: config.mode,
      modeSource,
      stateDir: chosenStateDir,
      actor,
    })

    const { index, reportPath } = this._scanAndPersist({ fs, project, config, actor })
    this.registry.upsert({
      projectId: project.projectId,
      root: project.root,
      stateDir: project.stateDir,
      mode: config.mode,
      name: project.name,
      createdAt: project.createdAt,
      updatedAt: now,
    })
    return { created, recovered, project, config, index, reportPath }
  }

  async mapProject({ selector = null, cwd, actor = 'human_command' } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) {
      throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init [<root>] [strict|standard]。`)
    }
    const { fs, project, config } = this._loadProject(entry)
    const { index, reportPath } = this._scanAndPersist({ fs, project, config, actor })
    this.registry.upsert({
      projectId: project.projectId,
      root: project.root,
      stateDir: project.stateDir,
      mode: config.mode,
      name: project.name,
      createdAt: project.createdAt,
      updatedAt: nowIso(this.clock),
    })
    return { created: false, recovered: false, project, config, index, reportPath }
  }

  async _generateBriefForEntry(entry, { reason = 'brief', persist = true, now } = {}) {
    const { fs, project, config } = this._loadProject(entry)
    const generatedAt = now ?? this.clock()
    const canonical = loadCanonicalSources({ fs, config, now: generatedAt })
    const brief = composeBrief({ project, config, canonical, now: generatedAt })
    const reportPath = `${config.stateDir}/reports/brief.md`
    const briefPath = `${config.stateDir}/state/brief.json`
    if (persist) {
      fs.writeStateText('reports/brief.md', renderBriefReport(brief))
      fs.writeStateJson('state/brief.json', brief)
      this._audit(fs, project, 'brief.generated', {
        reason,
        briefId: brief.briefId,
        briefHash: brief.briefHash,
        generatedAt: brief.generatedAt,
        tokenEstimate: brief.tokenEstimate,
        maxTokens: brief.maxTokens,
        sources: brief.stats.sources,
        omitted: brief.omitted,
        omittedItems: brief.omittedItems,
        empty: brief.empty,
        questionsCount: brief.questionsCount,
      })
    }
    return { fs, project, config, brief, reportPath, briefPath, cacheHit: false }
  }

  /** Re-read canonical materials and compose/persist a fresh brief. No LLM. */
  async generateBrief({ selector = null, cwd, reason = 'brief', persist = true, now } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) {
      throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init [<root>] [strict|standard]。`)
    }
    return this._generateBriefForEntry(entry, { reason, persist, now })
  }

  /**
   * Audit-only diagnostic for the pre-step brief path. Never throws; used to
   * distinguish "listener not reached" from "skipped/folded/failed" in real
   * smoke evidence. Contains metadata only (no brief text, no session body).
   */
  recordBriefPreStep({ cwd, outcome, reason = null, step = null, turn = null, briefId = null, briefHash = null, tokenEstimate = null, errorCode = null, errorMessage = null, origin = null } = {}) {
    try {
      if (!cwd) return
      const entry = this._resolveEntry({ cwd })
      if (!entry) return
      const { fs, project } = this._loadProject(entry)
      this._audit(fs, project, 'brief.pre_step', {
        outcome,
        reason,
        step,
        turn,
        briefId,
        briefHash,
        tokenEstimate,
        errorCode,
        errorMessage,
        origin,
        sessionOrigin: origin,
      })
    } catch { /* diagnostics must never affect the Worker or the pre-step decision */ }
  }

  _cachedBrief(fs, project) {
    let brief = null
    try {
      brief = fs.readStateJson('state/brief.json', null)
    } catch (error) {
      if (error instanceof AssistantError && (error.code === 'STATE_CORRUPT' || error.code === 'STATE_READ_FAILED')) {
        return { brief: null, error: error.code }
      }
      throw error
    }
    if (brief === null) return { brief: null, error: null }
    if (brief.projectId !== project.projectId
      || typeof brief.text !== 'string'
      || typeof brief.briefHash !== 'string'
      || typeof brief.tokenEstimate !== 'number'
      || !Array.isArray(brief.sections)
      || !Array.isArray(brief.sources)) {
      return { brief: null, error: 'STATE_STALE' }
    }
    return { brief, error: null }
  }

  /** Plain `/assistant brief`: show the cached brief, composing once if absent. */
  async getOrCreateBrief({ selector = null, cwd } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) {
      throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init [<root>] [strict|standard]。`)
    }
    const { fs, project, config } = this._loadProject(entry)
    const cached = this._cachedBrief(fs, project)
    if (cached.brief !== null) {
      if (!fs.stateExists('reports/brief.md')) {
        fs.writeStateText('reports/brief.md', renderBriefReport(cached.brief))
      }
      return {
        fs,
        project,
        config,
        brief: cached.brief,
        reportPath: `${config.stateDir}/reports/brief.md`,
        briefPath: `${config.stateDir}/state/brief.json`,
        cacheHit: true,
      }
    }
    return this._generateBriefForEntry(entry, { reason: 'brief_command', persist: true })
  }

  _renderBriefCommand(result) {
    const { brief, reportPath } = result
    const lines = []
    if (brief.empty) lines.push('项目助理：尚未建立可用的项目档案（未找到可用权威材料；不注入、不编造状态）。')
    lines.push(brief.text)
    lines.push('')
    lines.push(`报告：${reportPath}`)
    lines.push(`briefHash：${brief.briefHash}；估算 ${brief.tokenEstimate}/${brief.maxTokens} tokens（${brief.tokenEstimator}）；截断：${brief.omitted ? '是' : '否'}`)
    lines.push(result.cacheHit
      ? '提示：以上为当前简报缓存，未重新读取权威文件、未注入会话；需要更新用 /assistant brief refresh。'
      : '提示：简报已保存；本命令不自动注入会话。需要更新/排入会话用 /assistant brief refresh。')
    return lines.join('\n')
  }

  async _refreshBriefResult(result, briefInjector) {
    const { brief, reportPath } = result
    const lines = []
    lines.push('项目简报已刷新')
    lines.push(`- briefHash：${brief.briefHash}`)
    lines.push(`- 预算：${brief.tokenEstimate}/${brief.maxTokens} tokens（${brief.tokenEstimator}）；截断：${brief.omitted ? '是' : '否'}`)
    if (reportPath) lines.push(`- 报告：${reportPath}`)
    if (brief.empty) {
      lines.push('- 注入：项目档案尚未建立，未找到可用权威材料；不注入空白/编造的简报。')
      return lines.join('\n')
    }
    if (!briefInjector) {
      lines.push('- 注入：当前宿主未提供会话注入通道；未排队。')
      lines.push('')
      lines.push(brief.text)
      return lines.join('\n')
    }
    const { committed, pending } = await briefInjector.inspect()
    const samePending = pending.find((item) => item.briefHash === brief.briefHash)
    if (samePending) {
      lines.push('- 注入：相同 briefHash 的简报已在待处理队列，不重复追加。')
      return lines.join('\n')
    }
    const lastCommitted = committed.length > 0 ? committed[committed.length - 1] : null
    if (lastCommitted && lastCommitted.briefHash === brief.briefHash) {
      lines.push('- 注入：简报无变化（与当前会话最近一次已提交简报的 briefHash 相同），不重复追加。')
      return lines.join('\n')
    }
    const supersedes = lastCommitted?.briefHash ?? null
    const message = createBriefUserMessage(brief, { refresh: true, supersedesBriefHash: supersedes })
    const delivery = await briefInjector.inject(message)
    const status = delivery?.agentStatus ?? briefInjector.agentStatus
    lines.push(`- 注入：已排入队列（refresh=true；supersedes=${supersedes ?? '无'}）。`)
    lines.push(status === 'running'
      ? '- 生效时机：当前回合运行中，将在下一步边界生效（若回合正要结束，可能多一个 step）。'
      : '- 生效时机：当前会话空闲；不会自动唤醒，将在你下一条消息前生效。')
    lines.push('- 旧简报保留在会话日志中，不追溯删除。')
    lines.push('')
    lines.push(brief.text)
    return lines.join('\n')
  }

  /**
   * Explicit human `/assistant close`: one sleep-style consolidation job for
   * the current session. Only proposals/questions/reports/jobs/checkpoints are
   * written; authoritative files are never touched here.
   */
  async closeSession({ selector = null, cwd, sessionId, readSession, llm, signal, now } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) {
      throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init [<root>] [strict|standard]。`)
    }
    const { fs, project, config } = this._loadProject(entry)
    const clockNow = now ?? this.clock()
    const audit = (event, extra = {}) => this._audit(fs, project, event, extra ?? {})
    return runCloseJob({ fs, project, config, sessionId, readSession, llm, now: clockNow, signal, audit })
  }

  _latestCloseJob(fs, project, config) {
    let entries
    try { entries = fs.readdir(`${config.stateDir}/jobs`) } catch { return null }
    const names = entries
      .filter((entry) => entry.kind === 'file' && /^job-close-.*\.json$/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse()
    for (const name of names) {
      try {
        const job = fs.readStateJson(`jobs/${name}`, null)
        if (job && job.kind === 'close' && job.projectId === project.projectId) return job
      } catch { /* skip unreadable job, status remains usable */ }
    }
    return null
  }

  renderCloseResult(result) {
    const { job, reportPath, skipped } = result
    const lines = []
    if (skipped) {
      lines.push('收尾整理：没有新的会话增量，跳过（未调用模型，未生成提案/问题）。')
      lines.push(`- 作业：${job.id}；会话：${job.sessionId}`)
      lines.push(`- 检查点保持：seq ${job.input?.processedToSeq ?? job.coverage?.processedToSeq ?? '—'}`)
      lines.push('- 权威文件未修改。')
      return lines.join('\n')
    }
    const r = job.result ?? {}
    const partial = job.coverage?.partial === true
    lines.push(partial ? '收尾整理完成（partial：只处理了前面的块，检查点停在此）' : '收尾整理完成')
    lines.push(`- 作业：${job.id}；会话：${job.sessionId}`)
    lines.push(`- 覆盖：seq ${job.coverage?.fromSeq}..${job.coverage?.upToSeq}；已处理到 seq ${job.coverage?.processedToSeq}`)
    if (partial) lines.push(`- 未处理（下次续跑）：seq ${job.coverage?.remainingFromSeq}..${job.coverage?.upToSeq}`)
    lines.push(`- 模型调用：${job.usage?.calls ?? 0} 次；tokens 输入 ${job.usage?.inputTokens ?? 0} / 输出 ${job.usage?.outputTokens ?? 0}`)
    lines.push(`- 新建待审提案：${(r.createdProposals ?? []).length} 个${(r.createdProposals ?? []).length ? `（${r.createdProposals.join('、')}）` : ''}`)
    if ((r.updatedProposals ?? []).length > 0) lines.push(`- 已有 pending 提案补充证据：${r.updatedProposals.join('、')}`)
    lines.push(`- 新建冲突/澄清问题：${(r.createdQuestions ?? []).length} 个${(r.createdQuestions ?? []).length ? `（${r.createdQuestions.join('、')}）` : ''}`)
    if ((r.updatedQuestions ?? []).length > 0) lines.push(`- 已有问题补充证据：${r.updatedQuestions.join('、')}`)
    const duplicateCount = (r.duplicates ?? []).length
    const suppressedCount = (r.suppressed ?? []).length
    const deferredCount = (r.deferred ?? []).length
    const droppedCount = (r.dropped ?? []).length
    lines.push(`- 重复/拒绝后抑制/超限延后/丢弃：${duplicateCount}/${suppressedCount}/${deferredCount}/${droppedCount}`)
    if ((r.sopSignals ?? []).length > 0) lines.push(`- SOP 观察（仅建议，未生效）：${r.sopSignals.length} 条，详见报告`)
    const newSuggestions = r.sopSuggestionsNew ?? []
    const suggestions = r.sopSuggestions ?? []
    if (newSuggestions.length > 0) {
      lines.push(`- 本次新形成跨会话 SOP 建议：${newSuggestions.length} 条（仅建议；用 /assistant sop list 查看，不会自动起草或生效）`)
      for (const item of newSuggestions) lines.push(`  - 建议起草 SOP：${item.title}（独立会话 ${item.independentSessions} 个；processKey ${item.processKey}；confidence ${item.confidence}）`)
    } else if (suggestions.length > 0) {
      lines.push(`- 已有跨会话 SOP 建议：${suggestions.length} 条（仅建议；用 /assistant sop list 查看）`)
      for (const item of suggestions) lines.push(`  - 建议起草 SOP：${item.title}（独立会话 ${item.independentSessions} 个；processKey ${item.processKey}；confidence ${item.confidence}）`)
    }
    lines.push(`- 报告：${reportPath}`)
    lines.push('- 安全边界：只写状态区（提案/问题/报告/作业/检查点）；未修改任何权威文件；pending 提案不会自动应用或进入简报。')
    return lines.join('\n')
  }

  /**
   * S4: list proposals (read-only). Default pending; status=all shows all.
   */
  listProposals({ selector = null, cwd, status = 'pending', withTargetCheck = false } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs, project, config } = this._loadProject(entry)
    const result = listProposalSummaries(fs, config.stateDir, status)
    return {
      ...result,
      project: { projectId: project.projectId, name: project.name, root: project.root },
      proposals: withTargetCheck
        ? result.proposals.map((proposal) => ({ ...proposal, targetCheck: inspectProposalTarget(fs, proposal) }))
        : result.proposals,
    }
  }

  /**
   * Read-only cross-project inbox: pending proposals for every registered
   * project, grouped by project, with the same target-state check as the
   * single-project review route. A broken project is reported in-band so one
   * bad state directory cannot hide the other projects' pending work.
   */
  listInbox({ withTargetCheck = true } = {}) {
    const projects = []
    let total = 0
    let pendingProjectCount = 0
    let errorProjectCount = 0
    for (const entry of this.registry.list()) {
      const base = { projectId: entry.projectId, name: entry.name, root: entry.root }
      try {
        const { fs, project, config } = this._loadProject(entry)
        const result = listProposalSummaries(fs, config.stateDir, 'pending')
        const pending = withTargetCheck
          ? result.proposals.map((proposal) => ({ ...proposal, targetCheck: inspectProposalTarget(fs, proposal) }))
          : result.proposals
        if (pending.length > 0) pendingProjectCount += 1
        total += pending.length
        projects.push({
          ...base,
          projectId: project.projectId,
          name: project.name,
          root: project.root,
          counts: result.counts,
          total: result.total,
          pending,
        })
      } catch (error) {
        errorProjectCount += 1
        projects.push({
          ...base,
          counts: {},
          total: 0,
          pending: [],
          error: { code: error?.code ?? 'INBOX_PROJECT_FAILED', message: String(error?.message ?? error).slice(0, 300) },
        })
      }
    }
    return { projects, total, projectCount: projects.length, pendingProjectCount, errorProjectCount }
  }

  renderProposalList(result, status) {
    const lines = []
    lines.push(`提案列表（${status}）：${result.proposals.length} 个；全部 ${result.total} 个`)
    const countText = Object.entries(result.counts).map(([key, count]) => `${key} ${count}`).join('、')
    if (countText !== '') lines.push(`- 按状态：${countText}`)
    if (result.proposals.length === 0) {
      lines.push(status === 'pending' ? '- 当前没有待审提案。' : `- 没有状态为 ${status} 的提案。`)
    } else {
      for (const proposal of result.proposals) {
        const evidenceCount = Array.isArray(proposal.evidence) ? proposal.evidence.length : 0
        const expired = proposal.expiresAt && Date.parse(proposal.expiresAt) < this.clock().getTime() ? '；已过期' : ''
        lines.push(`- ${proposal.id} | ${proposal.status} | ${proposal.title} | ${proposal.type} → ${proposal.target?.path ?? '?'} | risk ${proposal.risk ?? '?'} | 证据 ${evidenceCount} | 创建 ${proposal.createdAt}${expired}`)
      }
    }
    lines.push('- 查看全文：/assistant show <proposal-id>；批准/拒绝只走人类命令。')
    return lines.join('\n')
  }

  /** S4: show a full proposal (human-readable Markdown + current target check); no mutation. */
  showProposal({ selector = null, cwd, proposalId } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs } = this._loadProject(entry)
    const proposal = loadProposal(fs, proposalId)
    const targetState = inspectProposalTarget(fs, proposal)
    const lines = [renderProposalMarkdown(proposal).trimEnd(), '', '## 当前目标检查（只读）']
    if (proposal.change?.mode === 'new_file' || proposal.type === 'create_sop') {
      if (targetState.newFile) lines.push(`- 目标文件尚不存在（${proposal.target?.path ?? '?'}）；这是新建提案，批准后才会创建为 active SOP。`)
      else if (targetState.exists) lines.push(`- 目标已存在（${proposal.target?.path ?? '?'}）；新建提案不会覆盖，现在批准会标 stale。请重新起草或改用更新提案。`)
      else lines.push(`- 目标当前不可检查（${proposal.target?.path ?? '?'}；${targetState.reason ?? 'READ_FAILED'}）；现在批准不会覆盖任何文件。`)
    } else if (targetState.exists) {
      if (targetState.matchesBaseHash) lines.push(`- 目标当前哈希与 baseHash 匹配（${proposal.target.path}）；可尝试 /assistant approve ${proposal.id}。`)
      else lines.push(`- 目标当前哈希与 baseHash 不匹配（${proposal.target.path}）；现在批准会标 stale 并保留当前文件。请重新生成提案${proposal.type === 'create_sop' || proposal.type === 'update_sop' ? '（/assistant sop 或 sop update）' : '（/assistant close）'}。`)
    } else {
      lines.push(`- 目标当前不可读取/不存在（${proposal.target?.path ?? '?'}；${targetState.reason ?? 'READ_FAILED'}）；现在批准不会覆盖任何文件。`)
    }
    return { proposal, targetState, text: `${lines.join('\n')}\n` }
  }

  async _rebuildAfterApply(entry, { fs, project, config, now }) {
    const warnings = []
    let indexRebuilt = false
    let briefRebuilt = false
    let briefHash = null
    let briefTokenEstimate = null
    try {
      this._scanAndPersist({ fs, project, config, actor: 'approval_applied' })
      indexRebuilt = true
    } catch (error) {
      warnings.push(`index:${error?.code ?? 'REBUILD_FAILED'}`)
    }
    try {
      const generated = await this._generateBriefForEntry(entry, { reason: 'post_apply', persist: true, now: now ?? this.clock() })
      briefRebuilt = true
      briefHash = generated.brief.briefHash
      briefTokenEstimate = generated.brief.tokenEstimate
    } catch (error) {
      warnings.push(`brief:${error?.code ?? 'REBUILD_FAILED'}`)
    }
    try {
      this._audit(fs, project, 'cache.rebuilt', { indexRebuilt, briefRebuilt, briefHash, warnings })
    } catch { /* applied result must stand even if a best-effort cache audit fails */ }
    return { indexRebuilt, briefRebuilt, briefHash, briefTokenEstimate, warnings }
  }

  /** S4: human approve; applies by hash check + backup + atomic write + verification. */
  async approveProposal({ selector = null, cwd, proposalId, confirmText = null, actor = 'human_command', commandId = null, sessionId = null, now } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs, project, config } = this._loadProject(entry)
    const clockNow = now ?? this.clock()
    const audit = (event, extra = {}) => this._audit(fs, project, event, extra ?? {})
    const result = await runApprove({
      fs, project, config, proposalId, now: clockNow, actor, commandId, sessionId, confirmText, audit,
    })
    let rebuild = null
    if (result.proposal?.status === 'applied') {
      rebuild = await this._rebuildAfterApply(entry, { fs, project, config, now: clockNow })
    }
    return { ...result, rebuild }
  }

  /** S4: human reject; state-only, no target write. */
  async rejectProposal({ selector = null, cwd, proposalId, reason, actor = 'human_command', commandId = null, sessionId = null, now } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs, project, config } = this._loadProject(entry)
    const audit = (event, extra = {}) => this._audit(fs, project, event, extra ?? {})
    return runReject({
      fs, project, config, proposalId, reason, now: now ?? this.clock(), actor, commandId, sessionId, audit,
    })
  }

  renderApproveResult(result) {
    const { proposal, backupPath, oldHash, newHash, encoding, eol, job, rebuild, warning } = result
    const isSop = proposal.type === 'create_sop' || proposal.type === 'update_sop'
    const lines = []
    lines.push(`提案已应用：${proposal.id}`)
    lines.push(`- 状态：${proposal.status}；批准人：${proposal.decidedBy ?? 'human_command'}${proposal.decisionCommandId ? `；命令：${proposal.decisionCommandId}` : ''}；时间：${proposal.appliedAt}`)
    if (oldHash === null || oldHash === undefined) {
      lines.push(`- 目标：${proposal.target.path}（新建文件；应用后哈希 ${String(newHash ?? '').slice(0, 19)}…）`)
    } else {
      lines.push(`- 目标：${proposal.target.path}（旧哈希 ${oldHash.slice(0, 19)}… → 新哈希 ${newHash.slice(0, 19)}…）`)
    }
    if (backupPath) lines.push(`- 备份：${backupPath}（应用前哈希 ${oldHash}，已回读校验）`)
    else lines.push('- 备份：无（新建文件，不存在旧版本可备份）')
    lines.push(`- 编码/换行：${encoding} / ${eol}${result.addedLeadingNewline ? '（原文末尾无换行，已补分隔换行）' : ''}`)
    if (isSop) {
      const appliedVersion = result.version ?? proposal.sop?.version ?? '?'
      const previous = result.previousVersion ? `；基于 ${result.previousVersion} 更新` : ''
      lines.push(`- SOP：${proposal.sop?.id ?? '?'} 已由 draft 转为 active（版本 ${appliedVersion}${previous}）；批准前草案不在 docs/SOP，也不会被 lookup 返回${previous ? '；旧版备份见上' : ''}。`)
    }
    lines.push(`- 作业：${job.id}`)
    if (rebuild) {
      lines.push(`- 缓存重建：文件索引 ${rebuild.indexRebuilt ? '已刷新' : '未刷新'}；简报 ${rebuild.briefRebuilt ? `已重建（${rebuild.briefTokenEstimate ?? '?'} tokens，hash ${String(rebuild.briefHash ?? '').slice(0, 19)}…）` : '未重建'}`)
      if (rebuild.warnings.length > 0) lines.push(`- 缓存重建警告：${rebuild.warnings.join('；')}（提案已应用；可手动 /assistant map 或 /assistant brief refresh）`)
    }
    if (warning) lines.push(`- 警告：${warning.code}（${warning.message}）`)
    lines.push(isSop
      ? '- 安全边界：这是人类 /assistant approve 命令路径；SOP 先通过静态检查与目标存在/baseHash 检查，再独占新建或备份后原子写、回读、审计。Worker 无审批工具。'
      : '- 安全边界：这是人类 /assistant approve 命令路径；备份→同目录临时文件→原子替换→回读哈希校验→审计。Worker 无审批工具。')
    return lines.join('\n')
  }

  renderRejectResult(result) {
    const { proposal, job } = result
    const lines = []
    lines.push(`提案已拒绝：${proposal.id}`)
    lines.push(`- 状态：${proposal.status}；操作人：${proposal.decidedBy ?? 'human_command'}${proposal.decisionCommandId ? `；命令：${proposal.decisionCommandId}` : ''}；时间：${proposal.decidedAt}`)
    lines.push(`- 原因：${proposal.rejectionReason ?? '未记录'}`)
    lines.push(`- 目标文件未修改：${proposal.target?.path ?? '?'}`)
    lines.push(`- 作业：${job.id}`)
    lines.push('- 后续：同 dedupeKey 的自动重提会被抑制；只有出现新的独立证据并再次 close 才会生成带 previousRejection 的新提案。')
    return lines.join('\n')
  }

  /**
   * Read-only automatic-consolidation status for the review UI / status text.
   * Never mutates state and never triggers a job.
   */
  getAutoInfo({ selector = null, cwd } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) return null
    const { fs, project, config } = this._loadProject(entry)
    let lastJob = null
    try { lastJob = this._latestCloseJob(fs, project, config) } catch { lastJob = null }
    return {
      registered: true,
      projectId: project.projectId,
      ...describeAutoStatus({ fs, config, now: this.clock(), lastJob }),
    }
  }

  async getStatus({ selector = null, cwd } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) {
      return { initialized: false, cwd: normalizeRootSafe(cwd ?? process.cwd()), registryFile: this.registryFile }
    }
    const { fs, project, config } = this._loadProject(entry)
    let index = null
    let indexError = null
    try {
      index = fs.readStateJson('state/file-index.json', null)
      if (index !== null && index.projectId !== project.projectId) {
        indexError = '文件索引属于另一个项目，已忽略；请运行 /assistant map。'
        index = null
      }
    } catch (error) {
      if (error instanceof AssistantError) indexError = `文件索引不可用（${error.code}）；请运行 /assistant map 重建。`
      else throw error
    }
    let brief = null
    let briefError = null
    try {
      const cached = this._cachedBrief(fs, project)
      brief = cached.brief
      briefError = cached.error
    } catch (error) {
      if (error instanceof AssistantError) briefError = error.code
      else throw error
    }
    let pendingProposals = 0
    let openQuestions = 0
    let lastClose = null
    let statusError = null
    try {
      pendingProposals = loadProposals(fs, config.stateDir).filter((item) => item.status === 'pending').length
      openQuestions = loadQuestionsState(fs).questions.filter((item) => item.status === 'open').length
    } catch (error) {
      statusError = error instanceof AssistantError ? error.code : 'STATUS_READ_FAILED'
    }
    try { lastClose = this._latestCloseJob(fs, project, config) } catch { lastClose = null }
    const autoInfo = describeAutoStatus({ fs, config, now: this.clock(), lastJob: lastClose })
    return {
      initialized: true,
      project,
      config,
      index,
      indexError,
      brief,
      briefError,
      pendingProposals,
      openQuestions,
      lastClose,
      autoInfo,
      statusError,
      reportPath: `${config.stateDir}/reports/file-map.md`,
      registryFile: this.registryFile,
    }
  }

  renderStatus(status) {
    if (!status.initialized) {
      return [
        '项目助理：尚未初始化',
        `- 当前目录：${status.cwd}`,
        '- 未找到包含当前目录的已注册项目。',
        '- 初始化：/assistant init [<root>] [strict|standard]；省略 root 时使用当前会话目录。',
        '- 默认 strict：常规轮次/brief 不调用 LLM；只有显式 /assistant close 才调用已配置模型；不改用户文件。',
      ].join('\n')
    }
    const { project, config, index } = status
    const lines = []
    lines.push('项目助理：已初始化')
    lines.push(`- 项目：${project.name}（项目 ID：${project.projectId}）`)
    lines.push(`- 根目录：${project.root}`)
    const autoInfo = status.autoInfo
    const modeNote = config.mode === 'strict'
      ? '默认 strict；常规轮次/brief 不调用 LLM，仅显式 /assistant close 调用模型；自动整理不启用'
      : autoInfo?.enabled
        ? `自动整理已开启：会话空闲 ≥ ${autoInfo.idleMinutes} 分钟且有未处理增量时自动调用模型生成待审提案（不自动应用）`
        : '自动整理已关闭（consolidation.auto=false）；仅显式 /assistant close 调用模型'
    lines.push(`- 数据模式：${config.mode}（${modeLabel(config, project)}）；${modeNote}`)
    lines.push(`- 状态目录：${config.stateDir}`)
    lines.push(`- 登记索引：${status.registryFile}`)
    if (index === null) {
      lines.push(`- 文件地图：尚未生成或不可用${status.indexError ? `；${status.indexError}` : '；请运行 /assistant map。'}`)
    } else {
      const s = index.stats
      lines.push(`- 最近索引：${index.generatedAt}（文件 ${s.files} 个；已读内容 ${s.indexedFiles} 个 / ${formatBytesSafe(s.contentBytesRead)}；仅元数据 ${s.metadataOnlyFiles} 个）`)
      lines.push(`- 枚举/截断：条目 ${s.entriesScanned}/${index.limits.maxFiles}；文件枚举截断：${s.filesTruncated ? '是' : '否'}；内容预算耗尽：${s.contentBudgetExhausted ? '是' : '否'}`)
      const required = index.health.required.map((item) => `${item.path} ${glyph(item.status)}`).join('；')
      const optional = index.health.optional.filter((item) => item.status !== 'missing').map((item) => `${item.path} ${glyph(item.status)}`).join('；')
      lines.push(`- 关键权威文件：${required}${optional ? `；${optional}` : ''}`)
      lines.push(`- 本次本地引用：${index.references.length} 条；缺失：${s.brokenReferences} 条；可疑/失效：${s.referenceIssues} 条`)
      lines.push(`- 缺失标记：${s.missingCount} 个（仅报告，不删除任何文件）`)
      if (index.warnings.length > 0) {
        lines.push('- 提醒：')
        for (const warning of index.warnings) lines.push(`  - ${warning}`)
      }
      lines.push(`- 文件地图报告：${status.reportPath}`)
    }
    lines.push(`- 最近简报：${status.brief
      ? `${status.brief.generatedAt}（${status.brief.tokenEstimate}/${status.brief.maxTokens} tokens；${status.brief.briefHash.slice(0, 19)}…；截断：${status.brief.omitted ? '是' : '否'}）`
      : `尚未生成（可运行 /assistant brief）${status.briefError ? `；缓存不可用（${status.briefError}）` : ''}`}`)
    const lastClose = status.lastClose
    lines.push(`- 待审提案：${status.pendingProposals ?? 0} 个 pending（/assistant proposals 查看；仅人类 approve 会应用）`)
    lines.push(`- 未解冲突：${status.openQuestions ?? 0} 个 open（见 state/questions.json；只报数量，不进入简报）`)
    lines.push(`- 上次收尾整理：${lastClose
      ? `${lastClose.finishedAt ?? lastClose.startedAt}（${lastClose.trigger === 'auto' ? '自动' : '手动'}；${lastClose.id}；${lastClose.status}${lastClose.coverage?.partial ? '；partial' : ''}；calls ${lastClose.usage?.calls ?? 0}）`
      : '尚未运行（可运行 /assistant close）'}`)
    lines.push(`- 最近失败：${lastClose?.status === 'failed' ? `${lastClose.error?.code ?? 'CLOSE_FAILED'}（${lastClose.error?.message ?? ''}）` : '无'}`)
    if (autoInfo) {
      const usage = autoInfo.usage
      lines.push(`- 自动整理：${autoInfo.enabled
        ? `已开启（空闲 ≥ ${autoInfo.idleMinutes} 分钟；后台周期轮询 + 唤醒补扫 + 启动补做；首次启用只自动处理基线之后的新增量）`
        : autoInfo.reason === 'strict_explicit_only' ? '不启用（strict 仅显式）' : '未启用（consolidation.auto=false）'}`)
      lines.push(`- 自动用量：最近 1 小时 ${usage.runsLastHour}/${usage.runsLimit} 次；今日 ${usage.tokensToday}/${usage.tokensLimit} tokens（本机时间窗口；上限 0 表示不允许自动调用）`)
      if (autoInfo.lastTickAt) lines.push(`- 自动调度心跳：${autoInfo.lastTickAt}${autoInfo.lastTickError ? `；上次调度异常：${autoInfo.lastTickError.code ?? 'AUTO_TICK_FAILED'}（${autoInfo.lastTickError.message ?? ''}）` : ''}`)
      if (autoInfo.stateError) lines.push(`- 自动状态文件不可读：${autoInfo.stateError}（下次自动调度会重建派生的 state/auto.json）`)
      if (autoInfo.retryAt) lines.push(`- 自动重试：不早于 ${autoInfo.retryAt}（失败不推进检查点）`)
    }
    lines.push('- S5：/assistant sop <主题> 起草 SOP 草案（显式调用模型）；/assistant audit 基础漂移审计（只读）；/assistant questions 与 /assistant resolve；Worker 只读工具 project_assistant_lookup。')
    if (status.statusError) lines.push(`- 状态读取提醒：${status.statusError}（待审/冲突计数可能不完整）`)
    lines.push('- 说明：文件地图与简报是派生物，不是权威；规则/口径以权威原文为准；常规轮次/brief 不调用 LLM；自动或显式整理都只写状态区并生成待审提案，不会自动应用；只有人类 approve 才在哈希/备份/原子写/审计闭环下应用。')
    return lines.join('\n')
  }

  renderIndexResult(result, { action = 'init' } = {}) {
    const { created, recovered, project, config, index, reportPath } = result
    let heading
    if (action === 'map') heading = '项目文件地图已刷新'
    else if (created) heading = '项目助理已初始化'
    else if (recovered) heading = '项目助理已恢复登记并完成索引'
    else heading = '项目助理已重新初始化并刷新索引'
    const lines = []
    lines.push(heading)
    lines.push(`- 项目：${project.name}（项目 ID：${project.projectId}）`)
    lines.push(`- 根目录：${project.root}`)
    const autoSummary = config.mode === 'standard'
      ? (config.consolidation?.auto === true
        ? `自动整理已开启（空闲 ≥ ${config.consolidation.minIntervalMinutes} 分钟后自动生成待审提案，不自动应用）；首次启用只自动处理基线之后的新增量`
        : '自动整理已关闭（consolidation.auto=false）；仅显式 /assistant close 调用模型')
      : '默认 strict；常规轮次不调用 LLM；仅显式 /assistant close 调用模型；自动整理不启用'
    lines.push(`- 数据模式：${config.mode}（${modeLabel(config, project)}）；${autoSummary}`)
    lines.push(`- 状态目录：${config.stateDir}`)
    const s = index.stats
    lines.push(`- 文件地图：${s.files} 个文件（已读内容 ${s.indexedFiles} 个，仅元数据 ${s.metadataOnlyFiles} 个；本次读取 ${formatBytesSafe(s.contentBytesRead)}）`)
    lines.push(`- 枚举/截断：条目 ${s.entriesScanned}/${index.limits.maxFiles}；文件枚举截断：${s.filesTruncated ? '是' : '否'}；内容预算耗尽：${s.contentBudgetExhausted ? '是' : '否'}`)
    lines.push(`- 关键权威文件：${index.health.required.map((item) => `${item.path} ${glyph(item.status)}`).join('；')}`)
    lines.push(`- 本地引用：${index.references.length} 条；缺失：${s.brokenReferences} 条；可疑/失效：${s.referenceIssues} 条`)
    if (index.warnings.length > 0) {
      lines.push('- 提醒：')
      for (const warning of index.warnings) lines.push(`  - ${warning}`)
    }
    lines.push(`- 报告：${reportPath}`)
    lines.push('- 安全边界：只读用户文件；本次只写状态区与登记索引；未修改任何权威文件。')
    return lines.join('\n')
  }

  /** S5 read-only lookup (also used by the Worker lookup tool). */
  lookup({ selector = null, cwd, query = '', kinds = null, maxResults = 8 } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs, project, config } = this._loadProject(entry)
    return lookupProject({ fs, config, project, query, kinds, maxResults, now: this.clock() })
  }

  /** S5 question list; human command adapter only. */
  listQuestionsForCommand({ selector = null, cwd, status = 'open' } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs } = this._loadProject(entry)
    return listQuestions({ fs, status })
  }

  /** S5 human-only question resolution; state + audit only, never canonical. */
  resolveQuestionCommand({ selector = null, cwd, questionId, resolution, actor = 'human_command', commandId = null, now } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs, project } = this._loadProject(entry)
    return resolveQuestion({
      fs, questionId, resolution, actor, commandId, now: now ?? this.clock(),
      audit: (event, extra = {}) => this._audit(fs, project, event, extra ?? {}),
    })
  }

  /** S5 deterministic audit; read-only for user files, state report + job only. */
  runAuditCommand({ selector = null, cwd, actor = 'human_command', now } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs, project, config } = this._loadProject(entry)
    return runAudit({
      fs, project, config, actor, now: now ?? this.clock(),
      audit: (event, extra = {}) => this._audit(fs, project, event, extra ?? {}),
    })
  }

  /** S5 explicit SOP draft (LLM called only from this human command path). */
  async draftSop({ selector = null, cwd, topic, llm, signal, sessionId = null, actor = 'human_command', now } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs, project, config } = this._loadProject(entry)
    const result = await runSopDraft({
      fs, project, config, topic, llm, signal, sessionId, now: now ?? this.clock(),
      audit: (event, extra = {}) => this._audit(fs, project, event, extra ?? {}),
    })
    return result
  }

  /** Explicit SOP update draft; the target is selected by exact active SOP ID. */
  async updateSop({ selector = null, cwd, sopId, changeRequest, llm, signal, sessionId = null, actor = 'human_command', now } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs, project, config } = this._loadProject(entry)
    const result = await runSopUpdate({
      fs, project, config, sopId, changeRequest, llm, signal, sessionId, now: now ?? this.clock(),
      audit: (event, extra) => this._audit(fs, project, event, extra ?? {}),
    })
    return result
  }

  /** S5 read-only SOP list: files under docs/SOP plus pending SOP proposals. */
  listSopStatus({ selector = null, cwd } = {}) {
    const entry = this._resolveEntry({ selector, cwd })
    if (entry === null) throw new AssistantError('PROJECT_NOT_REGISTERED', `当前目录尚未注册项目助理：${cwd ?? process.cwd()}。请先运行 /assistant init。`)
    const { fs, project, config } = this._loadProject(entry)
    const canonical = loadCanonicalSources({ fs, config, now: this.clock() })
    const proposals = loadProposals(fs, config.stateDir).filter((item) => (item.type === 'create_sop' || item.type === 'update_sop') && item.status === 'pending')
    return { project, config, sops: canonical.sops, activeSops: canonical.activeSops, pendingDrafts: proposals, suggestions: listSopSuggestions(fs) }
  }

  renderSopList(result) {
    const lines = []
    lines.push('SOP 状态（只读；列 docs/SOP、pending 草案与跨会话建议，不调用模型）')
    lines.push(`- 目录：${result.config.sop.dir}；文件 ${result.sops.length} 个；active ${result.activeSops.length} 个；pending SOP 草案 ${result.pendingDrafts.length} 个`)
    if (result.sops.length === 0) lines.push('- 还没有 SOP 文件。可用 /assistant sop <主题> 起草。')
    for (const sop of result.sops) {
      lines.push(`- ${sop.active ? 'active' : '非 active'} | ${sop.id} | ${sop.title} | 版本 ${sop.version ?? '?'} | ${sop.path}`)
    }
    if (result.pendingDrafts.length > 0) {
      lines.push('- pending 草案（未生效，不在 lookup 中）：')
      for (const proposal of result.pendingDrafts) {
        const warnings = proposal.sop?.staticCheck?.warnings?.length ?? 0
        const verb = proposal.type === 'update_sop' ? '拟更新' : '拟写入'
        lines.push(`  - ${proposal.id} | ${proposal.title} | ${verb} ${proposal.target?.path ?? '?'} | risk ${proposal.risk ?? '?'} | 警告 ${warnings}`)
      }
      lines.push('- 查看/批准：/assistant show <proposal-id>；/assistant approve <proposal-id> [确认文本]；/assistant reject <proposal-id> <原因>。')
    }
    const suggestions = Array.isArray(result.suggestions) ? result.suggestions : []
    if (suggestions.length === 0) {
      lines.push('- 跨会话 SOP 建议：暂无（需同一成功流程在至少 2 个独立会话中出现）。')
    } else {
      lines.push('- 建议起草 SOP（仅建议，未生效；不会自动建提案、写 docs/SOP 或进 lookup/brief）：')
      for (const item of suggestions) {
        const sessions = (item.sessions ?? []).join('、')
        lines.push(`  - 建议起草 SOP：${item.title}（独立会话 ${item.independentSessions} 个：${sessions}；processKey ${item.processKey}；confidence ${item.confidence}）`)
      }
      lines.push('- 如需起草，由负责人显式运行 /assistant sop <主题>；系统不会自动生成或批准。')
    }
    return lines.join('\n')
  }

  renderSopDraftResult(result) {
    const { proposal, reportPath, staticCheck, job } = result
    const isUpdate = proposal.type === 'update_sop'
    const lines = []
    lines.push(isUpdate ? `SOP 更新草案已生成（未生效）：${proposal.id}` : `SOP 草案已生成（未生效）：${proposal.id}`)
    if (isUpdate) {
      lines.push(`- SOP 编号：${proposal.sop?.id ?? '?'}；拟更新：${proposal.target?.path ?? '?'}（基于 ${proposal.sop?.baseVersion ?? '?'}，拟升为 ${proposal.sop?.targetVersion ?? '?'}；当前未写入 docs/SOP）`)
      lines.push(`- 提案状态：${proposal.status}（${proposal.sop?.version ?? '?'} draft）；风险：${proposal.risk ?? '?'}；仅提案区，等待负责人批准；批准前旧版仍生效`)
    } else {
      lines.push(`- SOP 编号：${proposal.sop?.id ?? '?'}；拟新建：${proposal.target?.path ?? '?'}（当前未写入 docs/SOP）`)
      lines.push(`- 提案状态：${proposal.status}（${proposal.sop?.version ?? '0.1'} draft）；风险：${proposal.risk ?? '?'}；仅提案区，等待负责人批准`)
    }
    lines.push(`- 静态检查：${staticCheck.ok ? '通过' : '未通过'}；错误 ${staticCheck.errors.length}；警告 ${staticCheck.warnings.length}；引用 ${staticCheck.references.length} 条；敏感扫描 ${staticCheck.sensitiveFindings.length} 项`)
    if (staticCheck.warnings.length > 0) {
      lines.push('- 静态警告（已写入提案 questions；批准时需确认文本）：')
      for (const item of staticCheck.warnings.slice(0, 8)) lines.push(`  - ${item}`)
    }
    lines.push(`- 作业：${job.id}；模型：${job.model?.provider ?? '?'}/${job.model?.model ?? '?'}；calls ${job.usage?.calls ?? 0}；tokens ${job.usage?.inputTokens ?? 0}/${job.usage?.outputTokens ?? 0}`)
    lines.push(`- 报告：${reportPath}`)
    lines.push(isUpdate
      ? '- 下一步：/assistant show <id> 查看更新草案全文；/assistant approve <id> "确认文本" 批准后备份旧版并替换为 active 新版本；/assistant reject <id> <原因> 拒绝。批准前 Worker 的 lookup 仍返回旧版。'
      : '- 下一步：/assistant show <id> 查看草案全文；/assistant approve <id> [确认文本] 批准后新建 active SOP；/assistant reject <id> <原因> 拒绝。批准前 Worker 的 lookup 不会返回它。')
    return lines.join('\n')
  }

  renderAuditResult(result) {
    const { reportPath, issues, counts, job } = result
    const lines = []
    lines.push(`项目审计完成（基础漂移审计，未调用模型，未修改权威文件）`)
    lines.push(`- 报告：${reportPath}`)
    lines.push(`- 结果：共 ${issues.length} 项；high ${counts.high ?? 0}、warn ${counts.warn ?? 0}、info ${counts.info ?? 0}`)
    if (issues.length === 0) lines.push('- 未发现基础漂移项。')
    for (const item of issues.slice(0, 12)) lines.push(`- [${item.level}] ${item.check}：${item.evidence}`)
    if (issues.length > 12) lines.push(`- ……其余 ${issues.length - 12} 项见报告。`)
    lines.push(`- 作业：${job.id}；P1 语义/LLM 深度审计未运行。`)
    lines.push('- 边界：只报告，不自动修复；所有权威文件修改仍需负责人确认并走正常审批。')
    return lines.join('\n')
  }

  /**
   * Execute a submitted `/assistant ...` human command and return a DSH
   * CommandResult. DSH passes every byte after the first command name as
   * rawInput, so a pasted block whose following lines begin with `/assistant`
   * is validated as a batch and then executed one command at a time in order.
   * The batch is reported as success only when every command succeeded.
   */
  async handleCommand(rawInput, options = {}) {
    let commands
    try {
      commands = parseAssistantCommands(rawInput)
    } catch (error) {
      return assistantCommandErrorResult(error)
    }
    if (commands.length === 1) return this._executeParsedCommand(commands[0], options)
    const outputs = []
    for (const command of commands) outputs.push(await this._executeParsedCommand(command, options))
    const failed = outputs.filter((output) => output.kind === 'error').length
    const succeeded = commands.length - failed
    const lines = [`项目助理：本次提交包含 ${commands.length} 条命令，已按顺序逐条执行（成功 ${succeeded}，失败 ${failed}）。`]
    for (let index = 0; index < commands.length; index += 1) {
      lines.push('')
      lines.push(`── 第 ${index + 1}/${commands.length} 条：${assistantCommandLabel(commands[index])} ──`)
      lines.push(outputs[index].text)
    }
    if (failed > 0) {
      lines.push('', `项目助理：${commands.length} 条命令中有 ${failed} 条失败；请查看对应输出，修正后可单独重试该条。`)
    }
    return { kind: failed === 0 ? 'success' : 'error', text: lines.join('\n') }
  }

  async _executeParsedCommand(command, { cwd, actor = 'human_command', briefInjector, closeDeps, commandId = null, sessionId = null } = {}) {
    try {
      if (command.name === 'help') return { kind: 'success', text: ASSISTANT_HELP }
      const baseCwd = cwd ?? process.cwd()
      if (command.name === 'init') {
        const result = await this.initProject({
          root: command.root,
          mode: command.mode,
          stateDir: command.stateDir,
          cwd: baseCwd,
          actor,
        })
        return { kind: 'success', text: this.renderIndexResult(result, { action: 'init' }) }
      }
      if (command.name === 'status') {
        const status = await this.getStatus({ selector: command.selector, cwd: baseCwd })
        return { kind: 'success', text: this.renderStatus(status) }
      }
      if (command.name === 'map') {
        const result = await this.mapProject({ selector: command.selector, cwd: baseCwd, actor })
        return { kind: 'success', text: this.renderIndexResult(result, { action: 'map' }) }
      }
      if (command.name === 'brief') {
        if (!command.refresh) {
          const result = await this.getOrCreateBrief({ selector: command.selector, cwd: baseCwd })
          return { kind: 'success', text: this._renderBriefCommand(result) }
        }
        const result = await this.generateBrief({ selector: command.selector, cwd: baseCwd, reason: 'refresh', persist: true })
        return { kind: 'success', text: await this._refreshBriefResult(result, briefInjector) }
      }
      if (command.name === 'close') {
        const deps = closeDeps ?? {}
        const result = await this.closeSession({
          selector: command.selector,
          cwd: baseCwd,
          sessionId: deps.sessionId,
          readSession: deps.readSession,
          llm: deps.llm,
          signal: deps.signal,
        })
        return { kind: 'success', text: this.renderCloseResult(result) }
      }
      if (command.name === 'proposals') {
        const result = this.listProposals({ selector: command.selector, cwd: baseCwd, status: command.status })
        return { kind: 'success', text: this.renderProposalList(result, command.status) }
      }
      if (command.name === 'show') {
        const result = this.showProposal({ selector: command.selector, cwd: baseCwd, proposalId: command.proposalId })
        return { kind: 'success', text: result.text }
      }
      if (command.name === 'approve') {
        const result = await this.approveProposal({
          selector: command.selector, cwd: baseCwd, proposalId: command.proposalId,
          confirmText: command.confirmText, actor, commandId,
          sessionId: sessionId ?? closeDeps?.sessionId ?? null,
        })
        return { kind: 'success', text: this.renderApproveResult(result) }
      }
      if (command.name === 'reject') {
        const result = await this.rejectProposal({
          selector: command.selector, cwd: baseCwd, proposalId: command.proposalId,
          reason: command.reason, actor, commandId,
          sessionId: sessionId ?? closeDeps?.sessionId ?? null,
        })
        return { kind: 'success', text: this.renderRejectResult(result) }
      }
      if (command.name === 'sop') {
        if (command.action === 'list') {
          return { kind: 'success', text: this.renderSopList(this.listSopStatus({ selector: command.selector, cwd: baseCwd })) }
        }
        const deps = closeDeps ?? {}
        if (command.action === 'update') {
          const result = await this.updateSop({
            selector: command.selector, cwd: baseCwd, sopId: command.sopId, changeRequest: command.changeRequest,
            llm: deps.llm, signal: deps.signal, sessionId: sessionId ?? deps.sessionId ?? null, actor,
          })
          return { kind: 'success', text: this.renderSopDraftResult(result) }
        }
        const result = await this.draftSop({
          selector: command.selector, cwd: baseCwd, topic: command.topic,
          llm: deps.llm, signal: deps.signal, sessionId: sessionId ?? deps.sessionId ?? null, actor,
        })
        return { kind: 'success', text: this.renderSopDraftResult(result) }
      }
      if (command.name === 'audit') {
        const result = this.runAuditCommand({ selector: command.selector, cwd: baseCwd, actor })
        return { kind: 'success', text: this.renderAuditResult(result) }
      }
      if (command.name === 'questions') {
        const result = this.listQuestionsForCommand({ selector: command.selector, cwd: baseCwd, status: command.status })
        return { kind: 'success', text: renderQuestionList(result, { status: command.status }) }
      }
      if (command.name === 'resolve') {
        const result = this.resolveQuestionCommand({
          selector: command.selector, cwd: baseCwd, questionId: command.questionId,
          resolution: command.resolution, actor, commandId,
        })
        return { kind: 'success', text: renderResolveResult(result) }
      }
      throw new AssistantError('USAGE', `未知子命令：${command.name}`)
    } catch (error) {
      return assistantCommandErrorResult(error)
    }
  }
}

function normalizeRootSafe(cwd) {
  try { return normalizeRoot(cwd) } catch { return String(cwd) }
}

function assistantCommandErrorResult(error) {
  if (error instanceof AssistantError) {
    return { kind: 'error', text: `项目助理：${error.message}${error.code ? `（${error.code}）` : ''}` }
  }
  return { kind: 'error', text: `项目助理内部错误：${error?.message ?? String(error)}` }
}

function assistantCommandLabel(command) {
  if (command.name === 'sop') return `sop ${command.action}`
  if (command.name === 'brief' && command.refresh) return 'brief refresh'
  if (command.name === 'proposals') return `proposals ${command.status}`
  if (command.name === 'questions') return `questions ${command.status}`
  return command.name
}

export { REQUIRED_CANONICAL_FILES, OPTIONAL_CANONICAL_FILES }
