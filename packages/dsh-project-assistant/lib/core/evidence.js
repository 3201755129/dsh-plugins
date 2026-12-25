/**
 * EvidenceReader helpers for S3.
 *
 * Raw session events are the evidence source. Only human prompts, assistant
 * text, tool calls/results and non-assistant human commands are kept; context
 * injections (including our brief), runtime/UI noise and streaming attempts are
 * skipped. Text is bounded and redacted before it enters a model prompt.
 */
import { sha256 } from './project-fs.js'
import { estimateTokens } from './brief-composer.js'
import { redactSensitive } from './sensitive.js'

const MAX_USER_CHARS = 1600
const MAX_ASSISTANT_CHARS = 1600
const MAX_TOOL_CALL_CHARS = 1200
const MAX_TOOL_RESULT_CHARS = 1200

export function extractTextContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function clip(text, maxChars) {
  const value = String(text ?? '')
  const chars = Array.from(value)
  if (chars.length <= maxChars) return { text: value, truncated: false, fullChars: chars.length }
  return { text: `${chars.slice(0, maxChars - 1).join('')}…`, truncated: true, fullChars: chars.length }
}

function clean(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim()
}

function buildEvidence(event, { type, actor, rawText, maxChars }) {
  const normalized = clean(rawText)
  if (normalized === '') return { evidence: null, reason: 'empty' }
  const fullHash = sha256(normalized)
  const redacted = redactSensitive(normalized)
  const bounded = clip(redacted.text, maxChars)
  return {
    evidence: {
      seq: event.seq,
      type,
      actor,
      text: bounded.text,
      fullChars: bounded.fullChars,
      truncated: bounded.truncated,
      sha256: fullHash,
      redactions: redacted.findings,
    },
    reason: null,
  }
}

/**
 * Convert one raw SessionEvent to a bounded evidence item, or skip it with a
 * stable reason. Never throws for unknown event shapes.
 */
export function eventToEvidence(event) {
  if (!event || typeof event !== 'object') return { evidence: null, reason: 'invalid_event' }
  const type = event.type
  const data = event.data ?? {}
  switch (type) {
    case 'user/message': {
      const kind = data.source?.kind
      if (kind !== 'user') return { evidence: null, reason: 'non_user_context' }
      return buildEvidence(event, { type, actor: 'user', rawText: extractTextContent(data.content), maxChars: MAX_USER_CHARS })
    }
    case 'assistant/message': {
      return buildEvidence(event, { type, actor: 'assistant', rawText: extractTextContent(data.message?.content ?? data.content), maxChars: MAX_ASSISTANT_CHARS })
    }
    case 'tool/call': {
      const name = typeof data.name === 'string' ? data.name : 'tool'
      const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '')
      return buildEvidence(event, { type, actor: 'tool', rawText: `tool ${name} arguments: ${args}`, maxChars: MAX_TOOL_CALL_CHARS })
    }
    case 'tool/result': {
      const text = extractTextContent(data.message?.content ?? data.content)
      const prefix = data.message?.isError || data.error ? 'tool result (error): ' : 'tool result: '
      const error = data.error ? ` ${data.error.name ?? ''} ${data.error.code ?? ''} ${data.error.reason ?? ''}`.trim() : ''
      return buildEvidence(event, { type, actor: 'tool', rawText: `${prefix}${error ? `${error} ` : ''}${text}`, maxChars: MAX_TOOL_RESULT_CHARS })
    }
    case 'command/run': {
      if (data.name === 'assistant') return { evidence: null, reason: 'assistant_command' }
      const args = typeof data.args === 'string' ? data.args : ''
      return buildEvidence(event, { type, actor: 'human', rawText: `command /${data.name ?? 'unknown'} ${args}`.trim(), maxChars: MAX_USER_CHARS })
    }
    case 'turn/end': {
      const kind = data.reason?.kind
      if (kind === 'error' || kind === 'aborted' || kind === 'interrupted') {
        return buildEvidence(event, { type, actor: 'system', rawText: `turn ${data.turn ?? '?'} ended: ${kind}`, maxChars: 300 })
      }
      return { evidence: null, reason: 'low_value' }
    }
    default:
      return { evidence: null, reason: 'low_value' }
  }
}

/**
 * Freeze the incremental raw-log range for one job.
 * @returns {{upToSeq: number, fromSeq: number, lastProcessedSeq: number, events: object[], rangeEmpty: boolean}}
 */
export function selectIncrementalEvents(snapshot, lastProcessedSeq = -1) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events : []
  const upToSeq = events.length === 0 ? -1 : events[events.length - 1].seq
  if (!Number.isInteger(lastProcessedSeq) || lastProcessedSeq < -1) {
    throw Object.assign(new Error('invalid checkpoint lastProcessedSeq'), { code: 'CHECKPOINT_INVALID' })
  }
  if (lastProcessedSeq > upToSeq) {
    throw Object.assign(new Error(`checkpoint seq ${lastProcessedSeq} is ahead of frozen session upToSeq ${upToSeq}`), { code: 'SESSION_LOG_SHORTER' })
  }
  const selected = events.filter((event) => event.seq > lastProcessedSeq && event.seq <= upToSeq)
  return {
    upToSeq,
    lastProcessedSeq,
    fromSeq: selected.length > 0 ? selected[0].seq : (upToSeq >= 0 ? Math.max(0, lastProcessedSeq + 1) : 0),
    events: selected,
    rangeEmpty: selected.length === 0,
  }
}

/** Collect included evidence and a compact skipped list for one range. */
export function collectEvidence(events) {
  const evidence = []
  const skipped = []
  const redactedCounts = {}
  let truncatedCount = 0
  for (const event of events) {
    const { evidence: item, reason } = eventToEvidence(event)
    if (item === null) {
      skipped.push({ seq: event.seq, type: event.type, reason: reason ?? 'low_value' })
      continue
    }
    evidence.push(item)
    if (item.truncated) truncatedCount += 1
    for (const name of item.redactions ?? []) redactedCounts[name] = (redactedCounts[name] ?? 0) + 1
  }
  const skippedCounts = {}
  for (const item of skipped) skippedCounts[item.reason] = (skippedCounts[item.reason] ?? 0) + 1
  return { evidence, skipped, truncatedCount, redactedCounts, skippedCounts }
}

/** Estimated tokens one evidence item costs inside the JSON prompt. */
export function evidenceTokenCost(item) {
  return estimateTokens(JSON.stringify(item)) + 16
}

/**
 * Plan chunks at evidence boundaries. Every chunk has at least one evidence
 * item; failed/oversized single events are reported rather than dropped.
 */
export function planChunks(evidence, { maxEvidenceTokens = 8000 } = {}) {
  const chunks = []
  let current = []
  let tokens = 0
  let overBudget = false
  for (const item of evidence) {
    const cost = evidenceTokenCost(item)
    if (current.length > 0 && tokens + cost > maxEvidenceTokens) {
      chunks.push({ evidence: current, tokens })
      current = []
      tokens = 0
    }
    if (cost > maxEvidenceTokens) overBudget = true
    current.push(item)
    tokens += cost
  }
  if (current.length > 0) chunks.push({ evidence: current, tokens })
  return { chunks, overBudget }
}
