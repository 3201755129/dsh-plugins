/**
 * DSH-facing brief injection helpers (S2).
 *
 * Initial brief: folded into `agent/pre-step`'s decision.messages so it is
 * committed as a user/message immediately before the first model request.
 * Refresh brief: queued with `agent.inject()` from the human /assistant brief
 * refresh command. No model tool exposes this path.
 */
import { createBriefUserMessage, isBriefMessage } from '../core/brief-message.js'
import { serviceOf } from './ctx-service.js'

export { createBriefUserMessage, isBriefMessage }

/** Scan the current model surface for a committed brief. */
export function hasCommittedBrief(session) {
  try {
    const nodes = session?.surface?.nodes
    if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function') return false
    for (const seq of nodes) {
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && isBriefMessage(event.data)) return true
    }
  } catch { /* a surface read failure must not block the Worker */ }
  return false
}

/** Extract brief user messages from raw session events. */
export function scanBriefEvents(events) {
  const result = []
  for (const event of events ?? []) {
    if (event?.type !== 'user/message' || !isBriefMessage(event.data)) continue
    const source = event.data.source ?? {}
    result.push({
      seq: event.seq,
      briefId: source.briefId ?? null,
      briefHash: source.briefHash ?? null,
      projectId: source.projectId ?? null,
      refresh: source.refresh === true,
      generatedAt: source.generatedAt ?? null,
    })
  }
  return result
}

/** Committed briefs from the raw log when possible, else the current surface. */
export async function readCommittedBriefs(ctx, agent) {
  try {
    const sessionQuery = serviceOf(ctx, 'sessionQuery')
    if (sessionQuery && typeof sessionQuery.readSession === 'function') {
      const snapshot = await sessionQuery.readSession(agent.id)
      if (snapshot && Array.isArray(snapshot.events)) return scanBriefEvents(snapshot.events)
    }
  } catch { /* fall back to the live surface */ }
  const result = []
  try {
    const nodes = agent?.session?.surface?.nodes ?? []
    for (const seq of nodes) {
      const event = agent.session.eventAt(seq)
      if (event?.type === 'user/message' && isBriefMessage(event.data)) {
        const source = event.data.source ?? {}
        result.push({
          seq: event.seq,
          briefId: source.briefId ?? null,
          briefHash: source.briefHash ?? null,
          projectId: source.projectId ?? null,
          refresh: source.refresh === true,
          generatedAt: source.generatedAt ?? null,
        })
      }
    }
  } catch { /* ignore */ }
  return result
}

function pendingBriefMessages(agent) {
  return [
    ...(agent?.inbox?.nextStep ?? []),
    ...(agent?.inbox?.nextTurn ?? []),
  ].filter(isBriefMessage)
}

/**
 * Command-side bridge for `/assistant brief refresh`: inspect committed and
 * pending briefs, then queue a refresh via `agent.inject()` (never wakes an
 * idle agent). Old pending refresh messages are replaced so at most one is
 * waiting.
 */
export function createBriefInjector({ ctx, agent }) {
  return {
    get agentStatus() {
      return agent?.status ?? 'unknown'
    },
    async inspect() {
      const committed = await readCommittedBriefs(ctx, agent)
      const pending = pendingBriefMessages(agent).map((message) => ({
        id: message.id,
        briefId: message.source?.briefId ?? null,
        briefHash: message.source?.briefHash ?? null,
        projectId: message.source?.projectId ?? null,
        refresh: message.source?.refresh === true,
      }))
      return { committed, pending }
    },
    async inject(message) {
      // Replace older pending brief messages rather than stacking versions.
      for (const queueName of ['nextStep', 'nextTurn']) {
        const items = agent?.inbox?.[queueName] ?? []
        for (const item of items) {
          if (!isBriefMessage(item)) continue
          try { agent.inbox.remove(item.id) } catch { /* best effort */ }
        }
      }
      agent.inject(message)
      try {
        const sessions = serviceOf(ctx, 'sessions')
        if (sessions && typeof sessions.flush === 'function') await sessions.flush(agent.session)
      } catch { /* inject already queued; flush is a durability bonus */ }
      return { agentStatus: agent?.status ?? 'unknown' }
    },
  }
}

/**
 * Decide and perform the first-request brief fold. All failures return the
 * original decision unchanged: a brief must never break a Worker turn.
 */
export async function runPreStepBrief({ service, agent, decision, signal, cwd, now, onOutcome }) {
  const report = (outcome, reason, extra = {}) => {
    try { onOutcome?.(outcome, reason, extra) } catch { /* diagnostics never affect the turn */ }
  }
  try {
    if (!decision || decision.kind === 'reject') { report('skipped', 'reject'); return decision }
    if (signal?.aborted) { report('skipped', 'aborted'); return decision }
    if (!Array.isArray(decision.messages) || decision.messages.length === 0) { report('skipped', 'empty_batch'); return decision }
    const session = agent?.session
    if (!session) { report('skipped', 'no_session'); return decision }
    if (session.header?.origin !== undefined) { report('skipped', 'session_origin', { origin: session.header.origin }); return decision }
    if (!session.header) { report('skipped', 'no_header'); return decision }
    let requestHeader
    try { requestHeader = session.requestHeader?.() } catch (error) {
      report('failed', 'request_header_error', { errorCode: error?.code ?? 'ERROR', errorMessage: String(error?.message ?? error).slice(0, 160) })
      return decision
    }
    if (requestHeader !== undefined) { report('skipped', 'request_header_present'); return decision }
    if (hasCommittedBrief(session)) { report('skipped', 'committed_brief'); return decision }
    if (decision.messages.some(isBriefMessage)) { report('skipped', 'batch_has_brief'); return decision }
    if (pendingBriefMessages(agent).length > 0) { report('skipped', 'pending_brief'); return decision }
    if (!cwd) { report('skipped', 'no_cwd'); return decision }
    let result
    try {
      result = await service.generateBrief({ cwd, now, reason: 'pre_step', persist: true })
    } catch (error) {
      report('failed', 'generate_failed', { errorCode: error?.code ?? 'ERROR', errorMessage: String(error?.message ?? error).slice(0, 160) })
      return decision
    }
    if (!result?.brief || result.brief.empty) { report('skipped', 'empty_brief'); return decision }
    const message = createBriefUserMessage(result.brief, { refresh: false })
    report('folded', null, {
      briefId: result.brief.briefId,
      briefHash: result.brief.briefHash,
      tokenEstimate: result.brief.tokenEstimate,
    })
    return { ...decision, messages: decision.messages.concat(message) }
  } catch (error) {
    report('failed', 'unexpected', { errorCode: error?.code ?? 'ERROR', errorMessage: String(error?.message ?? error).slice(0, 160) })
    return decision
  }
}

/**
 * Register the `agent/pre-step` listener on the plugin context.
 * @param {{ ctx: object, service: object, getCwd: (agent: object, signal?: AbortSignal) => Promise<string|null>|string|null, onPreStep?: (info: object) => void }} options
 */
export function attachBriefInjection({ ctx, service, getCwd, onPreStep }) {
  return ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const { agent, signal, step, turn } = payload ?? {}
      const cwd = await getCwd(agent, signal)
      // Auto-consolidation catch-up hook: cheap, synchronous, fire-and-forget.
      // A scheduler failure must never affect the Worker turn.
      if (typeof onPreStep === 'function' && signal?.aborted !== true) {
        try { onPreStep({ agent, cwd, step, turn }) } catch { /* scheduler kick is best effort */ }
      }
      return await runPreStepBrief({
        service,
        agent,
        decision,
        signal,
        cwd,
        onOutcome: (outcome, reason, extra = {}) => {
          // Only step 1 / folded / failed are audited: later steps normally
          // skip because requestHeader is already present and must not spam.
          if (!(step === 1 || outcome === 'folded' || outcome === 'failed')) return
          const event = { cwd, outcome, reason: reason ?? null, step: step ?? null, turn: turn ?? null, ...extra }
          if (typeof service.recordBriefPreStep === 'function') {
            try { service.recordBriefPreStep(event) } catch { /* diagnostics only */ }
          }
        },
      })
    } catch {
      return decision
    }
  }, { prepend: true })
}
