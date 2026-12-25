/**
 * Minimal one-shot LLM adapter for S3 close extraction.
 *
 * Uses only the configured DSH model route (agentDefaultModel.currentSelection
 * or an explicit consolidation.model override), calls ctx.llm.stream with a
 * system prompt + one user message, and accumulates text/usage/finish itself
 * (linked bundles cannot import DSH's BlockAssembler). No tools are offered.
 */
import { AssistantError } from '../core/errors.js'
import { serviceOf } from './ctx-service.js'

export const CLOSE_TIMEOUT_MS = 180000

function safeFailureCode(failure, fallback) {
  const code = failure?.code
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(code) ? code : fallback
}

/**
 * Resolve provider/model without saving selection or touching credentials.
 * `modelOverride` may be a model id (uses default provider) or "provider/model".
 */
export function resolveCloseModelSelection(ctx, modelOverride = null) {
  let selection = null
  try {
    const service = serviceOf(ctx, 'agentDefaultModel')
    if (service && typeof service.currentSelection === 'function') selection = service.currentSelection()
  } catch { selection = null }
  let provider = selection?.provider
  let model = selection?.model
  if (typeof modelOverride === 'string' && modelOverride.trim() !== '') {
    const value = modelOverride.trim()
    const slash = value.indexOf('/')
    if (slash > 0) {
      provider = value.slice(0, slash)
      model = value.slice(slash + 1)
    } else {
      model = value
    }
  }
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    throw new AssistantError('LLM_NO_MODEL', '未找到已配置的模型路由（agentDefaultModel 无选择且未配置 consolidation.model）；无法调用模型。')
  }
  return { provider, model }
}

/**
 * Create the adapter object consumed by runCloseJob.
 */
export function createDshLlmAdapter({ ctx, timeoutMs = CLOSE_TIMEOUT_MS }) {
  return {
    async complete({ system, messages, maxTokens, temperature, model, signal, purpose = 'project-assistant-close' }) {
      const llm = serviceOf(ctx, 'llm')
      if (!llm || typeof llm.stream !== 'function') {
        throw new AssistantError('LLM_UNAVAILABLE', '当前宿主未提供 ctx.llm.stream，无法调用模型。')
      }
      const selection = resolveCloseModelSelection(ctx, model)
      if (signal?.aborted) throw new AssistantError('ABORTED', '模型调用已取消。')
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      let stream
      try {
        stream = llm.stream({
          provider: selection.provider,
          model: selection.model,
          system,
          messages,
          maxTokens,
          temperature,
          signal: combined,
          purpose,
        })
      } catch (error) {
        if (signal?.aborted) throw new AssistantError('ABORTED', '模型调用已取消。')
        throw new AssistantError('LLM_CALL_FAILED', `模型调用无法开始：${String(error?.message ?? error).slice(0, 180)}`)
      }
      let text = ''
      let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      let finish = null
      let sawFinish = false
      const reportedUsage = () => {
        const inputTokens = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0
        const outputTokens = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0
        const totalTokens = Number.isFinite(usage.totalTokens) ? usage.totalTokens : inputTokens + outputTokens
        return { inputTokens, outputTokens, totalTokens }
      }
      const failureDetails = () => {
        const details = { usage: reportedUsage(), provider: selection.provider, model: selection.model }
        return details
      }
      try {
        for await (const chunk of stream) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
          else if (chunk?.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
            usage = {
              ...chunk.usage,
              inputTokens: Number.isFinite(chunk.usage.inputTokens) ? chunk.usage.inputTokens : 0,
              outputTokens: Number.isFinite(chunk.usage.outputTokens) ? chunk.usage.outputTokens : 0,
            }
            if (!Number.isFinite(usage.totalTokens)) usage.totalTokens = usage.inputTokens + usage.outputTokens
          } else if (chunk?.type === 'finish') {
            finish = chunk.reason ?? null
            sawFinish = true
          }
        }
      } catch (error) {
        if (signal?.aborted) throw new AssistantError('ABORTED', '模型调用已取消。', failureDetails())
        if (error?.name === 'TimeoutError') throw new AssistantError('LLM_TIMEOUT', `模型调用超过 ${Math.round(timeoutMs / 1000)} 秒。`, failureDetails())
        throw new AssistantError('LLM_CALL_FAILED', `模型流读取失败：${String(error?.message ?? error).slice(0, 180)}`, failureDetails())
      }
      if (!sawFinish) throw new AssistantError('LLM_STREAM_INCOMPLETE', '模型流缺少终止 finish 事件。', failureDetails())
      const kind = finish?.kind ?? 'unknown'
      if (kind === 'error' || kind === 'aborted') {
        const failureCode = safeFailureCode(finish?.failure, kind.toUpperCase())
        throw new AssistantError(`LLM_${failureCode}`, `模型调用失败（${failureCode}）；未使用本次输出。`, { ...failureDetails(), finishReason: kind })
      }
      if (kind === 'max-tokens') {
        throw new AssistantError('LLM_OUTPUT_TRUNCATED', '模型输出达到 maxTokens，JSON 不完整；未使用本次输出。', { ...failureDetails(), finishReason: kind })
      }
      if (kind === 'tool-calls') {
        throw new AssistantError('LLM_UNEXPECTED_TOOL_CALL', '模型返回了工具调用；close 只允许纯文本 JSON。', { ...failureDetails(), finishReason: kind })
      }
      return {
        text,
        usage: reportedUsage(),
        finishReason: kind,
        provider: selection.provider,
        model: selection.model,
      }
    },
  }
}
