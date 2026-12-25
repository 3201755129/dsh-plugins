/**
 * S5: open-question listing and human resolution.
 *
 * Resolving a question records the owner's answer in the state area and
 * removes it from the open count. It never edits a canonical file: recording
 * a decision in decisions.md still requires a separate human approval.
 */
import { AssistantError } from './errors.js'
import { loadQuestionsState } from './close-runner.js'
import { sanitizeForReport } from './close-protocol.js'

const MAX_RESOLUTION_CHARS = 500

export function listQuestions({ fs, status = 'open' } = {}) {
  const state = loadQuestionsState(fs)
  const questions = state.questions
  const counts = { open: 0, resolved: 0, dismissed: 0, other: 0 }
  for (const item of questions) {
    const key = ['open', 'resolved', 'dismissed'].includes(item?.status) ? item.status : 'other'
    counts[key] += 1
  }
  const selected = status === 'all'
    ? questions
    : questions.filter((item) => (status === 'open' ? (item?.status === undefined || item.status === 'open') : item?.status === status))
  return { questions: selected, counts, total: questions.length }
}

export function resolveQuestion({
  fs, questionId, resolution, actor = 'human_command', commandId = null,
  now = new Date(), audit = () => {},
}) {
  const id = String(questionId ?? '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(id)) {
    throw new AssistantError('QUESTION_ID_INVALID', `问题 ID 无效：${String(questionId ?? '').slice(0, 80)}`)
  }
  const sanitized = sanitizeForReport(resolution, MAX_RESOLUTION_CHARS)
  if (sanitized.text.trim() === '') throw new AssistantError('RESOLUTION_REQUIRED', 'resolve 必须给出一句明确的裁决/回答。')
  const state = loadQuestionsState(fs)
  const found = state.questions.find((item) => item?.id === id)
  if (!found) throw new AssistantError('QUESTION_NOT_FOUND', `问题不存在：${id}`)
  if (found.status !== 'open') {
    throw new AssistantError('QUESTION_NOT_OPEN', `问题 ${id} 当前状态为 ${found.status}，只有 open 可 resolve。`)
  }
  const nowIso = now.toISOString()
  const updated = {
    ...found,
    status: 'resolved',
    resolution: sanitized.text,
    resolvedBy: actor,
    resolvedAt: nowIso,
    resolvedCommandId: commandId ?? null,
    updatedAt: nowIso,
  }
  state.questions = state.questions.map((item) => (item?.id === id ? updated : item))
  fs.writeStateJson('state/questions.json', { schemaVersion: 1, questions: state.questions })
  try {
    audit('question.resolved', {
      questionId: id, resolutionChars: Array.from(sanitized.text).length,
      commandId: commandId ?? null, actor, findings: sanitized.findings,
    })
  } catch { /* resolution is already durable; audit best effort */ }
  return { question: updated, findings: sanitized.findings }
}

export function renderQuestionList(result, { status = 'open' } = {}) {
  const lines = []
  lines.push(`待澄清问题（${status}）：${result.questions.length} 个；全部 ${result.total} 个`)
  const countText = Object.entries(result.counts).filter(([, value]) => value > 0).map(([key, value]) => `${key} ${value}`).join('、')
  if (countText !== '') lines.push(`- 按状态：${countText}`)
  if (result.questions.length === 0) {
    lines.push(status === 'open' ? '- 当前没有 open 的冲突/澄清问题。' : `- 没有状态为 ${status} 的问题。`)
  } else {
    for (const item of result.questions) {
      const firstLine = String(item.question ?? '').split('\n')[0].slice(0, 120)
      lines.push(`- ${item.id} | ${item.status} | ${firstLine}`)
    }
    lines.push('- 查看全文：state/questions.json 或 /assistant questions all；解决：/assistant resolve <questionId> "<裁决/回答>"。')
    lines.push('- resolve 只记录负责人答案并关闭问题，不直接改权威文件；需要写入 decisions.md 仍需单独的人类 approve 提案。')
  }
  return lines.join('\n')
}

export function renderResolveResult(result) {
  const { question } = result
  const lines = []
  lines.push(`问题已解决：${question.id}`)
  lines.push(`- 状态：${question.status}；操作人：${question.resolvedBy ?? 'human_command'}${question.resolvedCommandId ? `；命令：${question.resolvedCommandId}` : ''}；时间：${question.resolvedAt}`)
  lines.push(`- 裁决/回答：${question.resolution ?? ''}`)
  lines.push('- 目标文件未修改：resolve 只写 state/questions.json 与审计；权威文件仍需另行批准。')
  if (Array.isArray(result.findings) && result.findings.length > 0) {
    lines.push(`- 已脱敏：${result.findings.join('、')}`)
  }
  return lines.join('\n')
}
