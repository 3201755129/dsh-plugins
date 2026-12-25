/**
 * Host-side automatic-consolidation scheduler.
 *
 * One cheap poll pass per minute is the safety net; wake (agent/pre-step via
 * attachBriefInjection's onPreStep), agent idle and archive are only extra
 * kicks. The core pass (runAutoTick) re-derives eligibility from durable
 * checkpoints and auto.json, so a missed event or restart can never lose work
 * or duplicate it. Scheduling is standard-mode only; strict projects are
 * skipped inside the core as well.
 */
import { runAutoTick } from '../core/auto-consolidation.js'
import { serviceOf } from './ctx-service.js'

export const AUTO_TICK_MS = 60_000
export const AUTO_INITIAL_DELAY_MS = 8_000
export const AUTO_WAKE_THROTTLE_MS = 15_000

function unavailable(reason) {
  return {
    available: false,
    reason,
    kick() {},
    async tick() { return { ok: false, error: { code: 'AUTO_UNAVAILABLE', message: reason }, projects: [] } },
  }
}

/**
 * @param {object} input
 * @param {object} input.ctx
 * @param {object} input.service AssistantService
 * @param {{ complete: Function } | undefined} input.llm
 * @param {(sessionId: string) => Promise<object>} input.readSession
 * @param {{ tickMs?: number, initialDelayMs?: number, wakeThrottleMs?: number, now?: () => Date }} [input.options]
 */
export function attachAutoConsolidation({ ctx, service, llm, readSession, options = {} }) {
  const query = serviceOf(ctx, 'sessionQuery')
  if (!query || typeof query.listSessions !== 'function' || typeof readSession !== 'function' || typeof llm?.complete !== 'function') {
    return unavailable('sessionQuery(listSessions/readSession) 或 LLM 服务不可用；自动整理不启用。')
  }
  const tickMs = Number.isFinite(options.tickMs) ? Math.max(5, options.tickMs) : AUTO_TICK_MS
  const initialDelayMs = Number.isFinite(options.initialDelayMs) ? Math.max(0, options.initialDelayMs) : AUTO_INITIAL_DELAY_MS
  const wakeThrottleMs = Number.isFinite(options.wakeThrottleMs) ? Math.max(0, options.wakeThrottleMs) : AUTO_WAKE_THROTTLE_MS
  const now = typeof options.now === 'function' ? options.now : () => new Date()

  const listSessions = (signal) => query.listSessions(signal)
  const listEvents = typeof query.listEvents === 'function' ? (sessionId) => query.listEvents(sessionId) : null
  const agents = serviceOf(ctx, 'agents')
  const isSessionBusy = typeof agents?.get === 'function'
    ? (sessionId) => {
        try {
          const agent = agents.get(sessionId)
          return agent !== undefined && agent !== null && agent.status === 'running'
        } catch { return false }
      }
    : null

  const lifecycle = new AbortController()
  let running = false
  let lastStartMs = 0
  let disposed = false

  async function tick(reason = 'timer') {
    if (disposed) return { ok: false, reason: 'disposed', projects: [] }
    if (running) return { ok: false, reason: 'already_running', projects: [] }
    running = true
    lastStartMs = Date.now()
    try {
      const result = await runAutoTick({
        service, listSessions, listEvents, readSession, llm,
        now: now(), signal: lifecycle.signal, isSessionBusy,
      })
      return { ...result, reason }
    } catch (error) {
      // Scheduling must never break the host or a Worker turn.
      return {
        ok: false, reason,
        error: { code: typeof error?.code === 'string' ? error.code : 'AUTO_TICK_FAILED', message: String(error?.message ?? error).slice(0, 300) },
        projects: [],
      }
    } finally {
      running = false
    }
  }

  function kick(reason = 'wake') {
    if (disposed) return
    const nowMs = Date.now()
    if (running || nowMs - lastStartMs < wakeThrottleMs) return
    void tick(reason)
  }

  // Primary trigger: periodic catch-up from durable checkpoints. The timer is
  // unref'd so a unit-test process can exit; while Desktop runs it still fires.
  ctx.effect(() => {
    disposed = false
    const first = setTimeout(() => { void tick('startup') }, initialDelayMs)
    const every = setInterval(() => { void tick('timer') }, tickMs)
    try { first.unref?.() } catch { /* browser-like timer */ }
    try { every.unref?.() } catch { /* browser-like timer */ }
    return () => {
      disposed = true
      try { lifecycle.abort() } catch { /* best effort */ }
      clearTimeout(first)
      clearInterval(every)
    }
  }, 'project-assistant: auto consolidation scheduler')

  // Extra kicks only. All handlers are synchronous and never await: a missed
  // or late event is harmless because the next poll reconciles checkpoints.
  ctx.effect(() => {
    const offs = []
    try {
      const off = ctx.on('agent/status', (payload) => {
        try { if (payload?.status === 'idle') kick('agent_idle') } catch { /* best effort */ }
      })
      if (typeof off === 'function') offs.push(off)
    } catch { /* optional event */ }
    try {
      const off = ctx.on('workspace/session-archived', () => { kick('session_archived') })
      if (typeof off === 'function') offs.push(off)
    } catch { /* optional event */ }
    return () => {
      for (const off of offs) {
        try { off() } catch { /* best effort */ }
      }
    }
  }, 'project-assistant: auto consolidation wake hooks')

  return { available: true, tick, kick }
}
