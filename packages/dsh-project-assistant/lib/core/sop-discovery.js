/**
 * P1 SOP discovery (advisory only).
 *
 * `close` already asks the model for per-chunk `sopSignals`. This module
 * deterministically aggregates those signals across independent sessions:
 * only repeated, step-consistent flows with success signals become
 * "建议起草 SOP" candidates. The normalized ordered steps are the stable
 * cross-session identity; the model-provided processKey is only an alias and
 * must never be the sole partition key (independent models can drift on the
 * free-form wording). Nothing here creates a proposal, writes docs/SOP,
 * changes lookup/brief, or calls a model.
 */
import { sha256 } from './project-fs.js'
import { detectSensitive } from './sensitive.js'

export const SOP_DISCOVERY_STATE = 'state/sop-candidates.json'
export const SOP_DISCOVERY_MIN_SESSIONS = 2
const MAX_ITEMS = 100
const MAX_EVIDENCE_PER_ITEM = 50
const MAX_STEPS = 12
const MAX_SUCCESS_SIGNALS = 8
const CONFIDENCE_RANK = { low: 0, medium: 1, high: 2 }

function truncateChars(value, max) {
  return Array.from(String(value ?? '')).slice(0, max).join('')
}

function cleanText(value, max = 400) {
  return truncateChars(String(value ?? '').replace(/\s+/g, ' ').trim(), max)
}

/** Normalize a model-provided process key; fall back to a stable title hash. */
export function normalizeSopProcessKey(rawKey, title) {
  let key = String(rawKey ?? '').trim().toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  if (key !== '' && /[\p{L}\p{N}]/u.test(key)) return key
  const base = cleanText(title, 300).toLowerCase()
  if (base === '') return ''
  return `auto-${sha256(base).replace(/^sha256:/, '').slice(0, 12)}`
}

/** Clean model-provided flow steps; empty/invalid arrays mean "not discoverable". */
export function normalizeSopSteps(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const value = truncateChars(String(item)
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^(?:[-*•]|\d+\s*[.)、])\s*/, '')
      .trim(), 300)
    if (value === '') continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value)
    if (out.length >= MAX_STEPS) break
  }
  return out
}

/** Comparison form for steps; storage keeps readable steps. */
export function compareSopSteps(steps) {
  return (steps ?? []).map((step) => String(step).toLowerCase().replace(/\s+/g, ' ').trim()).join('\n')
}

/** Stable cross-session grouping key derived only from normalized ordered steps. */
export function sopStepsKey(steps) {
  const normalized = normalizeSopSteps(steps)
  if (normalized.length === 0) return ''
  return `steps::${sha256(compareSopSteps(normalized)).replace(/^sha256:/, '').slice(0, 20)}`
}

function publicSuggestion(item) {
  return {
    id: item.id,
    processKey: item.processKey,
    processKeys: item.processKeys ?? [item.processKey],
    title: item.title,
    steps: item.steps,
    successSignals: item.successSignals,
    confidence: item.confidence,
    independentSessions: item.independentSessions,
    sessions: item.sessions,
    jobIds: item.jobIds,
    evidence: item.evidence,
    status: item.status,
    advisory: true,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    firstSuggestedAt: item.firstSuggestedAt,
  }
}

/** Read-only list of suggestions shown by `/assistant sop list`. */
export function listSopSuggestions(fs) {
  try {
    const state = fs.readStateJson(SOP_DISCOVERY_STATE, null)
    if (!state || typeof state !== 'object' || !Array.isArray(state.items)) return []
    return state.items.filter((item) => item?.status === 'suggested').map(publicSuggestion)
  } catch {
    return []
  }
}

/**
 * Merge one successful close job's validated sopSignals into the derived
 * candidate state. Returns all current suggestions and those first promoted
 * by this call. Replays are idempotent (evidence/session/job refs are unique).
 */
export function recordSopSignals({ fs, now = new Date(), jobId = null, sessionId = null, signals = [] }) {
  const nowIso = now.toISOString()
  let state = null
  try { state = fs.readStateJson(SOP_DISCOVERY_STATE, null) } catch { state = null }
  const items = new Map()
  if (state && typeof state === 'object' && Array.isArray(state.items)) {
    for (const item of state.items) if (item && typeof item === 'object' && typeof item.key === 'string') items.set(item.key, item)
  }
  const newlySuggested = []
  for (const signal of Array.isArray(signals) ? signals : []) {
    if (!signal || typeof signal !== 'object') continue
    const title = cleanText(signal.title, 200)
    const steps = normalizeSopSteps(signal.steps)
    const successSignals = [...new Set((Array.isArray(signal.successSignals) ? signal.successSignals : [])
      .filter((item) => typeof item === 'string')
      .map((item) => cleanText(item, 200)).filter(Boolean))].slice(0, MAX_SUCCESS_SIGNALS)
    if (title === '' || steps.length === 0 || successSignals.length === 0) continue
    const processKey = normalizeSopProcessKey(signal.processKey, title)
    if (processKey === '') continue
    if (detectSensitive([title, ...steps, ...successSignals].join('\n')).length > 0) continue
    if (typeof sessionId !== 'string' || sessionId === '' || typeof jobId !== 'string' || jobId === '') continue
    const refs = []
    for (const ref of Array.isArray(signal.evidence) ? signal.evidence : []) {
      if (!ref || !Number.isInteger(ref.seqFrom) || !Number.isInteger(ref.seqTo) || ref.seqFrom > ref.seqTo) continue
      refs.push({ sessionId, jobId, seqFrom: ref.seqFrom, seqTo: ref.seqTo })
    }
    if (refs.length === 0) continue
    const key = sopStepsKey(steps)
    let item = items.get(key)
    if (!item) {
      item = {
        key,
        id: `sop-suggest-${sha256(key).replace(/^sha256:/, '').slice(0, 10)}`,
        processKey,
        processKeys: [processKey],
        title,
        steps,
        successSignals: [],
        confidence: 'low',
        evidence: [],
        sessions: [],
        jobIds: [],
        independentSessions: 0,
        status: 'watching',
        advisory: true,
        createdAt: nowIso,
        updatedAt: nowIso,
        firstSuggestedAt: null,
      }
      items.set(key, item)
    }
    const processKeys = Array.isArray(item.processKeys) ? [...item.processKeys] : [item.processKey]
    if (typeof processKey === 'string' && processKey !== '' && !processKeys.includes(processKey)) processKeys.push(processKey)
    item.processKeys = processKeys
    const evidenceKeys = new Set((item.evidence ?? []).map((entry) => `${entry.sessionId}|${entry.jobId}|${entry.seqFrom}|${entry.seqTo}`))
    for (const ref of refs) {
      const refKey = `${ref.sessionId}|${ref.jobId}|${ref.seqFrom}|${ref.seqTo}`
      if (evidenceKeys.has(refKey) || (item.evidence?.length ?? 0) >= MAX_EVIDENCE_PER_ITEM) continue
      evidenceKeys.add(refKey)
      item.evidence.push(ref)
    }
    if (!item.sessions.includes(sessionId)) item.sessions.push(sessionId)
    if (!item.jobIds.includes(jobId)) item.jobIds.push(jobId)
    item.independentSessions = item.sessions.length
    for (const value of successSignals) if (!item.successSignals.includes(value)) item.successSignals.push(value)
    item.successSignals = item.successSignals.slice(0, MAX_SUCCESS_SIGNALS * 2)
    const incomingRank = CONFIDENCE_RANK[signal.confidence] ?? 0
    if (incomingRank > (CONFIDENCE_RANK[item.confidence] ?? 0)) item.confidence = signal.confidence
    item.updatedAt = nowIso
    if (item.sessions.length >= SOP_DISCOVERY_MIN_SESSIONS && item.status !== 'suggested') {
      item.status = 'suggested'
      item.firstSuggestedAt = nowIso
      newlySuggested.push(item.id)
    }
  }
  const capped = [...items.values()]
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, MAX_ITEMS)
  fs.writeStateJson(SOP_DISCOVERY_STATE, {
    schemaVersion: 1,
    updatedAt: nowIso,
    advisoryOnly: true,
    minIndependentSessions: SOP_DISCOVERY_MIN_SESSIONS,
    items: capped,
  })
  const suggestions = capped.filter((item) => item.status === 'suggested')
    .sort((a, b) => String(b.firstSuggestedAt ?? '').localeCompare(String(a.firstSuggestedAt ?? '')))
    .map(publicSuggestion)
  return {
    suggestions,
    newSuggestions: suggestions.filter((item) => newlySuggested.includes(item.id)),
    independentSessionsRequired: SOP_DISCOVERY_MIN_SESSIONS,
  }
}
