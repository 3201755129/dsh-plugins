/**
 * Error vocabulary shared by the core. Adapters render `message` to the human;
 * tests assert on stable `code` values instead of translated text.
 */
export class AssistantError extends Error {
  /**
   * @param {string} code stable machine-readable code, e.g. SCOPE_DENIED
   * @param {string} message human-readable Chinese explanation
   * @param {Record<string, unknown>} [details] optional structured context
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'AssistantError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export function isAssistantError(error) {
  return error instanceof AssistantError
}

export function errorCode(error) {
  return error && typeof error === 'object' && typeof error.code === 'string'
    ? error.code
    : undefined
}

/**
 * Usage carried by a failed model call. The DSH adapter attaches the usage it
 * already collected from the stream to AssistantError.details before throwing
 * on truncation/transport failures; runners must count it even when no
 * response object is returned.
 */
export function usageFromError(error) {
  const raw = error?.details?.usage ?? error?.usage
  if (raw === null || typeof raw !== 'object') return null
  const inputTokens = Number.isFinite(raw.inputTokens) ? raw.inputTokens : 0
  const outputTokens = Number.isFinite(raw.outputTokens) ? raw.outputTokens : 0
  const totalTokens = Number.isFinite(raw.totalTokens) ? raw.totalTokens : inputTokens + outputTokens
  return { inputTokens, outputTokens, totalTokens }
}

export function assert(condition, code, message, details) {
  if (!condition) throw new AssistantError(code, message, details)
}

/** Convert a Node filesystem error into a stable assistant error. */
export function fsError(error, fallbackCode, message) {
  if (isAssistantError(error)) return error
  return new AssistantError(fallbackCode, message, {
    causeCode: error && typeof error === 'object' && 'code' in error ? error.code : undefined,
  })
}
