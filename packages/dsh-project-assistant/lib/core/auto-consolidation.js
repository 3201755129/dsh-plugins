/**
 * Automatic session consolidation (standard mode only).
 *
 * Triggering, execution and approval are deliberately separate:
 *   - the Host scheduler polls registered projects and, after enough idle
 *     time, runs the same incremental close job that `/assistant close` uses;
 *   - the job may only write derived state (pending proposals / questions /
 *     reports / jobs / checkpoints); it never edits authoritative files;
 *   - a human still has to approve a proposal before anything is applied.
 *
 * Checkpoints are the catch-up source of truth. The scheduler does not depend
 * on archive/idle events arriving: a missed event is found on the next tick,
 * on wake (`agent/pre-step` kick) or after an application restart.
 *
 * All scheduling state is derived and lives in `<stateDir>/state/auto.json`.
 * On first enable it records a per-session baseline so existing history is
 * never silently auto-sent to the model; only increments after enablement
 * are auto-consolidated (manual `/assistant close` can still process history).
 */
import { AssistantError } from './errors.js'
import { loadCheckpointsState, runCloseJob } from './close-runner.js'

export const AUTO_STATE_FILE = 'state/auto.json'
export const AUTO_STATE_VERSION = 1
export const AUTO_DEFAULTS = Object.freeze({
  failureBackoffMinutes: 10,
  maxBackoffMinutes: 240,
  maxRunsPerHour: 6,
  maxTokensPerDay: 200000,
})
export const AUTO_BUSY_DEFER_MS = 60_000
const HOUR_MS = 60 * 60 * 1000
const ATTEMPT_TTL_MS = 48 * HOUR_MS
const MAX_ATTEMPTS = 200

function errorInfo(error, fallbackCode) {
  return {
    code: typeof error?.code === 'string' && error.code !== '' ? error.code : fallbackCode,
    message: String(error?.message ?? error).slice(0, 300),
  }
}

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** Scheduling policy derived from a normalized project config. */
export function autoPolicy(config) {
  const c = config?.consolidation ?? {}
  const idleMinutes = Math.max(1, numberOr(c.minIntervalMinutes, 10))
  const failureBackoffMinutes = Math.max(1, numberOr(c.autoFailureBackoffMinutes, AUTO_DEFAULTS.failureBackoffMinutes))
  const maxBackoffMinutes = Math.max(failureBackoffMinutes, numberOr(c.autoMaxBackoffMinutes, AUTO_DEFAULTS.maxBackoffMinutes))
  return {
    idleMinutes,
    idleMs: idleMinutes * 60_000,
    failureBackoffMinutes,
    failureBackoffMs: failureBackoffMinutes * 60_000,
    maxBackoffMinutes,
    maxBackoffMs: maxBackoffMinutes * 60_000,
    maxRunsPerHour: Math.max(0, numberOr(c.autoMaxRunsPerHour, AUTO_DEFAULTS.maxRunsPerHour)),
    maxTokensPerDay: Math.max(0, numberOr(c.autoMaxTokensPerDay, AUTO_DEFAULTS.maxTokensPerDay)),
  }
}

/** strict never runs automatically, even if consolidation.auto was set true. */
export function autoEnabledFor(config) {
  return config?.mode === 'standard' && config?.consolidation?.auto === true
}

export function emptyAutoState() {
  return {
    schemaVersion: AUTO_STATE_VERSION,
    updatedAt: null,
    lastTickAt: null,
    lastTickError: null,
    baseline: null,
    sessions: {},
    attempts: [],
  }
}

function stateCorrupt(detail) {
  return new AssistantError('STATE_CORRUPT', `state/auto.json 结构无效${detail ? `：${detail}` : ''}。`)
}

/** Load the derived scheduling state; an absent file is an empty state. */
export function loadAutoState(fs) {
  const raw = fs.readStateJson(AUTO_STATE_FILE, null)
  if (raw === null) return emptyAutoState()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw stateCorrupt()
  if (raw.schemaVersion !== AUTO_STATE_VERSION) throw stateCorrupt(`不支持的 schemaVersion=${String(raw.schemaVersion)}`)
  const sessions = raw.sessions ?? {}
  if (typeof sessions !== 'object' || Array.isArray(sessions)) throw stateCorrupt('sessions')
  for (const [id, entry] of Object.entries(sessions)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw stateCorrupt(`sessions.${id}`)
  }
  let baseline = null
  if (raw.baseline !== null && raw.baseline !== undefined) {
    if (typeof raw.baseline !== 'object' || Array.isArray(raw.baseline) || typeof raw.baseline.at !== 'string') throw stateCorrupt('baseline')
    const floors = raw.baseline.floors
    if (floors === null || typeof floors !== 'object' || Array.isArray(floors)) throw stateCorrupt('baseline.floors')
    baseline = { at: raw.baseline.at, floors: { ...floors } }
  }
  const attempts = Array.isArray(raw.attempts)
    ? raw.attempts.filter((item) => item && typeof item === 'object' && typeof item.at === 'string')
    : []
  return {
    schemaVersion: AUTO_STATE_VERSION,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    lastTickAt: typeof raw.lastTickAt === 'string' ? raw.lastTickAt : null,
    lastTickError: raw.lastTickError ?? null,
    baseline,
    sessions: { ...sessions },
    attempts,
  }
}

/** Persist derived scheduling state, pruning old attempt records. */
export function saveAutoState(fs, state, now = new Date()) {
  const nowMs = now.getTime()
  const attempts = state.attempts
    .filter((item) => {
      const at = Date.parse(item.at)
      return Number.isFinite(at) && nowMs - at <= ATTEMPT_TTL_MS
    })
    .slice(-MAX_ATTEMPTS)
  const next = {
    ...state,
    schemaVersion: AUTO_STATE_VERSION,
    updatedAt: now.toISOString(),
    attempts,
  }
  fs.writeStateJson(AUTO_STATE_FILE, next)
  state.attempts = attempts
  return next
}

/** Local calendar day key (the host's local timezone). */
export function localDayKey(ms) {
  const d = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Rolling one-hour run count and local-day token total from recorded auto attempts. */
export function budgetSnapshot(state, policy, now = new Date()) {
  const nowMs = now.getTime()
  const hourAgo = nowMs - HOUR_MS
  const today = localDayKey(nowMs)
  let runsLastHour = 0
  let tokensToday = 0
  for (const attempt of state.attempts ?? []) {
    const at = Date.parse(attempt.at)
    if (!Number.isFinite(at)) continue
    const calls = Number.isFinite(attempt.calls) ? attempt.calls : 0
    const tokens = Number.isFinite(attempt.tokens) ? attempt.tokens : 0
    if (at >= hourAgo && at <= nowMs && calls > 0) runsLastHour += 1
    if (localDayKey(at) === today) tokensToday += Math.max(0, tokens)
  }
  return {
    runsLastHour,
    tokensToday,
    runsLimit: policy.maxRunsPerHour,
    tokensLimit: policy.maxTokensPerDay,
  }
}

function isTurnOpen(records) {
  let latest = null
  for (const record of records) {
    if (!record || typeof record !== 'object') continue
    if (record.type !== 'turn/start' && record.type !== 'turn/end') continue
    if (latest === null || (Number.isInteger(record.seq) && (!Number.isInteger(latest.seq) || record.seq > latest.seq))) latest = record
  }
  return latest?.type === 'turn/start'
}

/**
 * Reduce lightweight session-query records (`seq`, `type`, `time`) or snapshot
 * events to the three facts scheduling needs. Never returns event content.
 */
export function probeFromRecords(records) {
  if (!Array.isArray(records) || records.length === 0) return null
  let upToSeq = -1
  let lastEventAt = null
  for (const record of records) {
    if (!record || typeof record !== 'object') continue
    if (Number.isInteger(record.seq) && record.seq > upToSeq) upToSeq = record.seq
    const time = Number(record.time)
    if (Number.isFinite(time)) lastEventAt = lastEventAt === null ? time : Math.max(lastEventAt, time)
  }
  if (upToSeq < 0) return null
  return { upToSeq, lastEventAt, turnOpen: isTurnOpen(records), eventCount: records.length }
}

function probeFromSnapshot(snapshot) {
  return probeFromRecords(snapshot?.events)
}

async function probeSession({ sessionId, listEvents, readSession }) {
  if (typeof listEvents === 'function') return probeFromRecords(await listEvents(sessionId))
  return probeFromSnapshot(await readSession(sessionId))
}

/** Only top-level user sessions: skip subagents, side conversations and forks. */
export function sessionIsAutoEligible(header) {
  if (!header || typeof header.id !== 'string' || header.id === '') return false
  if (header.origin === 'subagent' || header.origin === 'side') return false
  if (header.isSeeded === true) return false
  if (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0) return false
  return true
}

function ensureSessionState(state, sessionId) {
  const current = state.sessions[sessionId]
  const next = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {}
  state.sessions[sessionId] = next
  return next
}

function usageSummary(job) {
  const usage = job?.usage ?? {}
  const calls = Number.isFinite(usage.calls) ? usage.calls : 0
  const tokens = Number.isFinite(usage.totalTokens)
    ? usage.totalTokens
    : (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0)
  return { calls, tokens }
}

async function noteGlobalTickFailure({ service, now, error }) {
  const info = errorInfo(error, 'AUTO_LIST_FAILED')
  const at = now.toISOString()
  let entries = []
  try { entries = service.registry.list() } catch { entries = [] }
  for (const entry of entries) {
    try {
      const { fs, config } = service._loadProject(entry)
      if (!autoEnabledFor(config)) continue
      let state
      try { state = loadAutoState(fs) } catch { state = emptyAutoState() }
      state.lastTickAt = at
      state.lastTickError = { ...info, at }
      try { saveAutoState(fs, state, now) } catch { /* diagnostics only */ }
    } catch { /* one unreadable project must not hide the others */ }
  }
}

/**
 * One deterministic poll pass. Never throws for ordinary per-project failures:
 * returns `{ ok, at, scanned, projects: [...] }` with an outcome per project.
 * At most one close job is started per project per pass.
 *
 * @param {object} input
 * @param {import('./assistant.js').AssistantService} input.service
 * @param {() => Promise<object[]>} input.listSessions
 * @param {(sessionId: string) => Promise<object>} input.readSession
 * @param {((sessionId: string) => Promise<object[]>) | null} [input.listEvents]
 * @param {{ complete: Function }} input.llm
 */
export async function runAutoTick({
  service, listSessions, readSession, listEvents = null, llm, now = new Date(), signal, isSessionBusy = null,
}) {
  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  if (typeof listSessions !== 'function' || typeof readSession !== 'function' || typeof llm?.complete !== 'function') {
    return { ok: false, at: nowIso, error: { code: 'AUTO_UNAVAILABLE', message: '会话枚举/读取/模型服务不可用，本次未自动整理。' }, projects: [] }
  }
  let records
  try {
    records = await listSessions(signal)
    if (!Array.isArray(records)) throw new AssistantError('AUTO_LIST_FAILED', 'listSessions 未返回数组。')
  } catch (error) {
    const info = errorInfo(error, 'AUTO_LIST_FAILED')
    await noteGlobalTickFailure({ service, now, error })
    return { ok: false, at: nowIso, error: info, projects: [] }
  }

  const results = []
  let entries = []
  try { entries = service.registry.list() } catch (error) {
    const info = errorInfo(error, 'REGISTRY_INVALID')
    return { ok: false, at: nowIso, error: info, projects: [] }
  }
  // Sessions of every workspace share one list; memoize cwd -> projectId so a
  // poll does not re-read the registry for every session.
  const projectOfCwd = new Map()
  const projectForCwd = (cwd) => {
    if (typeof cwd !== 'string' || cwd === '') return null
    if (projectOfCwd.has(cwd)) return projectOfCwd.get(cwd)
    let projectId = null
    try {
      const resolved = service.registry.resolveCwd(cwd)
      if (resolved.status === 'ok') projectId = resolved.entry.projectId
    } catch { projectId = null }
    projectOfCwd.set(cwd, projectId)
    return projectId
  }

  for (const entry of entries) {
    let loaded
    try { loaded = service._loadProject(entry) } catch (error) {
      results.push({ projectId: entry.projectId, outcome: 'project_error', errorCode: errorInfo(error, 'PROJECT_LOAD_FAILED').code })
      continue
    }
    const { fs, project, config } = loaded
    if (!autoEnabledFor(config)) {
      results.push({ projectId: project.projectId, outcome: config.mode === 'standard' ? 'disabled' : 'strict' })
      continue
    }
    const policy = autoPolicy(config)
    let state
    let resetState = false
    try { state = loadAutoState(fs) } catch { state = emptyAutoState(); resetState = true }
    if (resetState) {
      try { fs.removeStateFile(AUTO_STATE_FILE) } catch { /* overwritten below */ }
      try { service._audit(fs, project, 'auto.state_reset', {}) } catch { /* best effort */ }
    }
    state.lastTickAt = nowIso
    state.lastTickError = null

    try {
      const candidates = records.filter((record) => record && record.header
        && sessionIsAutoEligible(record.header)
        && projectForCwd(record.header.cwd) === project.projectId)

      // First tick after enabling: remember each existing session's current
      // tail. Automatic work only starts after that baseline.
      if (state.baseline === null) {
        const floors = {}
        for (const record of candidates) {
          const id = record.header.id
          try {
            const probe = await probeSession({ sessionId: id, listEvents, readSession })
            floors[id] = probe === null ? -1 : probe.upToSeq
          } catch {
            floors[id] = null // retry capture on a later tick; never auto-process meanwhile
          }
        }
        state.baseline = { at: nowIso, floors }
        saveAutoState(fs, state, now)
        results.push({ projectId: project.projectId, outcome: 'baseline_initialized', sessions: Object.keys(floors).length })
        continue
      }

      const budget = budgetSnapshot(state, policy, now)
      if (budget.runsLastHour >= policy.maxRunsPerHour || budget.tokensToday >= policy.maxTokensPerDay) {
        saveAutoState(fs, state, now)
        results.push({ projectId: project.projectId, outcome: 'budget_exhausted', usage: budget })
        continue
      }

      let checkpoints
      try { checkpoints = loadCheckpointsState(fs) } catch (error) {
        throw new AssistantError(error?.code ?? 'CHECKPOINT_INVALID', `无法读取检查点，自动整理暂停：${error?.message ?? error}`)
      }
      let ran = false
      let waiting = 0
      let throttled = 0
      let busySessions = 0
      let unreadable = 0

      for (const record of candidates) {
        if (signal?.aborted) break
        const sessionId = record.header.id
        const prior = state.sessions[sessionId]
        if (prior && typeof prior.nextEligibleAt === 'string') {
          const next = Date.parse(prior.nextEligibleAt)
          if (Number.isFinite(next) && nowMs < next) { throttled += 1; continue }
        }
        if (typeof isSessionBusy === 'function') {
          let busy = false
          try { busy = isSessionBusy(sessionId) === true } catch { busy = false }
          if (busy) { busySessions += 1; continue }
        }

        const floors = state.baseline.floors
        const hasFloor = Object.prototype.hasOwnProperty.call(floors, sessionId)
        let floor = hasFloor ? floors[sessionId] : null
        if (hasFloor && floor === null) {
          // A baseline capture failed earlier. Capture it now and wait for a
          // later tick; never treat pre-existing history as a fresh increment.
          try {
            const probe = await probeSession({ sessionId, listEvents, readSession })
            floors[sessionId] = probe === null ? -1 : probe.upToSeq
            saveAutoState(fs, state, now)
          } catch { /* leave null and retry next tick */ }
          waiting += 1
          continue
        }
        const cpLast = Number.isInteger(checkpoints.sessions[sessionId]?.lastProcessedSeq) ? checkpoints.sessions[sessionId].lastProcessedSeq : -1
        const effectiveLast = typeof floor === 'number' && floor > cpLast ? floor : cpLast

        let probe = null
        let prefetched = null
        try {
          if (typeof listEvents === 'function') probe = probeFromRecords(await listEvents(sessionId))
          else {
            prefetched = await readSession(sessionId)
            probe = probeFromSnapshot(prefetched)
          }
        } catch { unreadable += 1; continue }
        if (probe === null || probe.upToSeq <= effectiveLast) continue
        if (probe.lastEventAt === null || nowMs - probe.lastEventAt < policy.idleMs || probe.turnOpen) {
          waiting += 1
          continue
        }

        // Freeze the content at job start. A snapshot may have advanced past
        // the lightweight probe; re-check idle/turn state on that snapshot.
        let snapshot = prefetched
        if (snapshot === null) {
          try { snapshot = await readSession(sessionId) } catch { unreadable += 1; continue }
        }
        const latest = probeFromSnapshot(snapshot)
        if (latest === null || latest.upToSeq <= effectiveLast) continue
        if (latest.lastEventAt === null || nowMs - latest.lastEventAt < policy.idleMs || latest.turnOpen) {
          waiting += 1
          continue
        }

        // A concurrent manual close may have advanced the checkpoint while we
        // were reading; re-check and let the next tick pick up the remainder.
        let latestCpLast = cpLast
        try {
          const fresh = loadCheckpointsState(fs).sessions[sessionId]?.lastProcessedSeq
          latestCpLast = Number.isInteger(fresh) ? fresh : -1
        } catch { /* keep the value already read */ }
        if (latestCpLast !== cpLast) { throttled += 1; continue }

        try {
          service._audit(fs, project, 'auto.enqueued', {
            sessionId, upToSeq: latest.upToSeq, checkpointSeq: cpLast, floorSeq: typeof floor === 'number' ? floor : null,
          })
        } catch { /* diagnostics only */ }

        let result = null
        let failure = null
        try {
          result = await runCloseJob({
            fs, project, config, sessionId, readSession, llm, now, signal,
            audit: (event, extra) => { try { service._audit(fs, project, event, extra ?? {}) } catch { /* best effort */ } },
            trigger: 'auto',
            prefetchedSnapshot: snapshot,
            floorSeq: typeof floor === 'number' ? floor : null,
          })
        } catch (error) { failure = error }
        const sessionState = ensureSessionState(state, sessionId)

        if (failure !== null) {
          if (failure?.code === 'PROJECT_BUSY') {
            sessionState.nextEligibleAt = new Date(nowMs + AUTO_BUSY_DEFER_MS).toISOString()
            sessionState.busyAt = nowIso
            saveAutoState(fs, state, now)
            results.push({ projectId: project.projectId, outcome: 'busy', sessionId, nextEligibleAt: sessionState.nextEligibleAt })
            ran = true
            break
          }
          const previousFailures = Number.isInteger(sessionState.consecutiveFailures) ? sessionState.consecutiveFailures : 0
          const consecutiveFailures = previousFailures + 1
          const backoffMs = Math.min(policy.failureBackoffMs * (2 ** (consecutiveFailures - 1)), policy.maxBackoffMs)
          const failedJob = failure?.details?.job ?? null
          const { calls, tokens } = usageSummary(failedJob)
          const nextEligibleAt = new Date(nowMs + backoffMs).toISOString()
          Object.assign(sessionState, {
            lastAttemptAt: nowIso,
            lastAttemptJobId: failedJob?.id ?? null,
            outcome: 'failed',
            consecutiveFailures,
            nextEligibleAt,
            lastErrorCode: failure?.code ?? 'CLOSE_FAILED',
            lastErrorAt: nowIso,
            lastProcessedSeq: cpLast,
          })
          if (calls > 0 || tokens > 0) {
            state.attempts.push({ at: nowIso, jobId: failedJob?.id ?? null, sessionId, calls, tokens, status: 'failed' })
          }
          saveAutoState(fs, state, now)
          results.push({
            projectId: project.projectId, outcome: 'failed', sessionId, errorCode: sessionState.lastErrorCode,
            consecutiveFailures, nextEligibleAt, jobId: failedJob?.id ?? null, calls, tokens,
          })
          ran = true
          break
        }

        const job = result.job
        const { calls, tokens } = usageSummary(job)
        const partial = job.coverage?.partial === true
        const outcome = calls === 0 ? 'skipped' : partial ? 'partial' : 'succeeded'
        const nextEligibleAt = new Date(nowMs + policy.idleMs).toISOString()
        Object.assign(sessionState, {
          lastAttemptAt: nowIso,
          lastAttemptJobId: job.id,
          outcome,
          consecutiveFailures: 0,
          nextEligibleAt,
          lastErrorCode: null,
          lastErrorAt: null,
          lastSuccessAt: nowIso,
          lastProcessedSeq: job.coverage?.processedToSeq ?? cpLast,
        })
        if (calls > 0 || tokens > 0) {
          state.attempts.push({ at: nowIso, jobId: job.id, sessionId, calls, tokens, status: 'succeeded' })
        }
        saveAutoState(fs, state, now)
        results.push({
          projectId: project.projectId, outcome: 'ran', sessionId, jobId: job.id, status: job.status,
          partial, calls, tokens, nextEligibleAt,
        })
        ran = true
        break
      }

      if (!ran) {
        saveAutoState(fs, state, now)
        results.push({ projectId: project.projectId, outcome: 'idle', candidates: candidates.length, waiting, throttled, busySessions, unreadable })
      }
    } catch (error) {
      const info = errorInfo(error, 'AUTO_TICK_FAILED')
      state.lastTickAt = nowIso
      state.lastTickError = { ...info, at: nowIso }
      try { saveAutoState(fs, state, now) } catch { /* diagnostics only */ }
      results.push({ projectId: project.projectId, outcome: 'error', errorCode: info.code, message: info.message })
    }
  }
  return { ok: true, at: nowIso, scanned: records.length, projects: results }
}

function summarizeLastJob(job) {
  if (!job) return null
  return {
    id: job.id ?? null,
    status: job.status ?? null,
    trigger: job.trigger === 'auto' ? 'auto' : 'manual',
    sessionId: job.sessionId ?? null,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    fromSeq: job.coverage?.fromSeq ?? null,
    upToSeq: job.coverage?.upToSeq ?? null,
    processedToSeq: job.coverage?.processedToSeq ?? null,
    partial: job.coverage?.partial === true,
    calls: Number.isFinite(job.usage?.calls) ? job.usage.calls : 0,
    inputTokens: Number.isFinite(job.usage?.inputTokens) ? job.usage.inputTokens : 0,
    outputTokens: Number.isFinite(job.usage?.outputTokens) ? job.usage.outputTokens : 0,
    errorCode: job.error?.code ?? null,
    errorMessage: job.error?.message ?? null,
  }
}

/**
 * Read-only snapshot for status/UI. Never throws on a broken derived auto
 * state; reports `stateError` instead so review of pending proposals still works.
 */
export function describeAutoStatus({ fs, config, now = new Date(), lastJob = null }) {
  const policy = autoPolicy(config)
  const mode = config?.mode ?? 'strict'
  const configuredAuto = config?.consolidation?.auto === true
  const enabled = autoEnabledFor(config)
  let state = emptyAutoState()
  let stateError = null
  try { state = loadAutoState(fs) } catch (error) {
    stateError = errorInfo(error, 'AUTO_STATE_UNREADABLE').code
  }
  const usage = budgetSnapshot(state, policy, now)
  let retryAt = null
  let lastAttempt = null
  const sessionId = lastJob?.sessionId ?? null
  if (sessionId && state.sessions[sessionId]) {
    const entry = state.sessions[sessionId]
    lastAttempt = {
      outcome: entry.outcome ?? null,
      nextEligibleAt: entry.nextEligibleAt ?? null,
      consecutiveFailures: Number.isInteger(entry.consecutiveFailures) ? entry.consecutiveFailures : 0,
    }
    if (entry.outcome === 'failed' && typeof entry.nextEligibleAt === 'string') retryAt = entry.nextEligibleAt
  }
  return {
    enabled,
    mode,
    configuredAuto,
    reason: enabled ? 'enabled' : mode !== 'standard' ? 'strict_explicit_only' : 'disabled_by_config',
    idleMinutes: policy.idleMinutes,
    limits: {
      maxRunsPerHour: policy.maxRunsPerHour,
      maxTokensPerDay: policy.maxTokensPerDay,
      failureBackoffMinutes: policy.failureBackoffMinutes,
      maxBackoffMinutes: policy.maxBackoffMinutes,
    },
    usage,
    baselineAt: state.baseline?.at ?? null,
    lastTickAt: state.lastTickAt ?? null,
    lastTickError: state.lastTickError ?? null,
    stateError,
    lastAttempt,
    retryAt,
    lastJob: summarizeLastJob(lastJob),
  }
}
