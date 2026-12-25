import { randomUUID } from 'node:crypto'
import { BRIEF_SOURCE_KIND } from './brief-composer.js'

export function isBriefMessage(message) {
  return Boolean(message && typeof message === 'object' && message.source?.kind === BRIEF_SOURCE_KIND)
}

/**
 * Build a valid, JSON-safe DSH-shaped UserMessage with a producer-owned
 * source kind. Kept in core (no DSH imports) so both the command path and the
 * pre-step adapter construct the exact same payload.
 */
export function createBriefUserMessage(brief, { refresh = false, supersedesBriefHash = null } = {}) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: brief.text }],
    source: {
      kind: BRIEF_SOURCE_KIND,
      schemaVersion: 1,
      form: refresh ? 'refresh' : 'initial',
      refresh: Boolean(refresh),
      briefId: brief.briefId,
      briefHash: brief.briefHash,
      projectId: brief.projectId,
      projectName: brief.projectName,
      generatedAt: brief.generatedAt,
      tokenEstimate: brief.tokenEstimate,
      maxTokens: brief.maxTokens,
      tokenEstimator: brief.tokenEstimator,
      supersedesBriefHash: refresh ? (supersedesBriefHash ?? null) : null,
      sources: (brief.sources ?? []).map((source) => ({ path: source.path, sha256: source.sha256 })),
    },
  }
}
