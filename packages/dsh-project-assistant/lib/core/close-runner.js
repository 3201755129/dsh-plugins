/**
 * S3 sleep/consolidation runner:
 *   project lock -> frozen raw-session snapshot -> incremental evidence ->
 *   bounded chunked LLM extraction -> strict validation -> dedupe/conflict ->
 *   proposals/questions -> report/job -> checkpoint.
 *
 * Failures never advance the checkpoint. Proposals are pending-only; nothing
 * here writes an authoritative file.
 */
import { randomUUID } from 'node:crypto'
import { AssistantError, usageFromError } from './errors.js'
import { sha256 } from './project-fs.js'
import { estimateTokens } from './brief-composer.js'
import { loadCanonicalSources } from './canonical-parser.js'
import { collectEvidence, planChunks, selectIncrementalEvents } from './evidence.js'
import {
  CLOSE_SYSTEM_PROMPT,
  PROPOSAL_TARGETS,
  buildClosePrompt,
  buildProposalContent,
  dedupeKeyFor,
  detectConflict,
  normalizeForDedupe,
  parseCloseJson,
  renderProposalMarkdown,
  sanitizeForReport,
  validateCloseOutput,
} from './close-protocol.js'
import { recordSopSignals } from './sop-discovery.js'
import { redactSensitive } from './sensitive.js'

export const LOCK_TIMEOUT_MS = 30 * 60 * 1000
export const MAX_CALL_ATTEMPTS_PER_CHUNK = 2

function compactStamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-').replace('Z', '')
}

function asAssistantError(error, fallbackCode, prefix) {
  if (error instanceof AssistantError) return error
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : fallbackCode
  return new AssistantError(code, `${prefix}${error?.message ?? String(error)}`)
}

function listJsonNames(fs, dir) {
  let entries
  try { entries = fs.readdir(dir) } catch { return [] }
  return entries.filter((entry) => entry.kind === 'file' && entry.name.endsWith('.json')).map((entry) => entry.name).sort()
}

export function loadProposals(fs, stateDir) {
  const proposals = []
  for (const name of listJsonNames(fs, `${stateDir}/proposals`)) {
    const proposal = fs.readStateJson(`proposals/${name}`, null)
    if (proposal && typeof proposal === 'object' && typeof proposal.id === 'string') proposals.push(proposal)
  }
  return proposals.sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.id.localeCompare(b.id))
}

export function loadQuestionsState(fs) {
  let raw = null
  try { raw = fs.readStateJson('state/questions.json', null) } catch (error) {
    if (error instanceof AssistantError && error.code === 'STATE_CORRUPT') throw error
    throw error
  }
  if (raw === null) return { schemaVersion: 1, questions: [] }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.questions)) {
    throw new AssistantError('STATE_CORRUPT', 'state/questions.json 结构无效。')
  }
  return { schemaVersion: raw.schemaVersion ?? 1, questions: raw.questions }
}

export function loadCheckpointsState(fs) {
  let raw = null
  try { raw = fs.readStateJson('state/checkpoints.json', null) } catch (error) { throw error }
  if (raw === null) return { schemaVersion: 1, sessions: {} }
  if (!raw || typeof raw !== 'object' || typeof raw.sessions !== 'object' || raw.sessions === null || Array.isArray(raw.sessions)) {
    throw new AssistantError('STATE_CORRUPT', 'state/checkpoints.json 结构无效。')
  }
  return { schemaVersion: raw.schemaVersion ?? 1, sessions: raw.sessions }
}

function writeJob(fs, job) {
  fs.writeStateJson(`jobs/${job.id}.json`, job)
}

function readLock(fs) {
  try {
    return { lock: fs.readStateJson('jobs/project.lock', null), corrupt: false }
  } catch (error) {
    if (error instanceof AssistantError && error.code === 'STATE_CORRUPT') return { lock: null, corrupt: true }
    throw error
  }
}

function isStaleLock(lock, now) {
  const heartbeat = Date.parse(lock?.heartbeatAt ?? lock?.startedAt ?? '')
  return !Number.isFinite(heartbeat) || now.getTime() - heartbeat > LOCK_TIMEOUT_MS
}

function acquireLock({ fs, now, jobId, sessionId }) {
  const existing = readLock(fs)
  if (existing.lock !== null) {
    if (!isStaleLock(existing.lock, now)) {
      throw new AssistantError('PROJECT_BUSY', `项目已有收尾/审批任务在运行（job ${existing.lock.jobId ?? 'unknown'}）；请稍后重试。`)
    }
    // Stale lock: remove and retry the exclusive create once.
    try { fs.removeStateFile('jobs/project.lock') } catch { /* fall through to EEXIST/busy */ }
  } else if (existing.corrupt) {
    try { fs.removeStateFile('jobs/project.lock') } catch { /* fall through */ }
  }
  const lock = { jobId, sessionId, pid: process.pid, startedAt: now.toISOString(), heartbeatAt: now.toISOString() }
  try {
    fs.createStateTextExclusive('jobs/project.lock', `${JSON.stringify(lock, null, 2)}\n`)
  } catch (error) {
    if (error instanceof AssistantError && error.code === 'STATE_EXISTS') {
      throw new AssistantError('PROJECT_BUSY', '项目已有收尾/审批任务在运行；请稍后重试。')
    }
    throw error
  }
  return lock
}

function heartbeat(fs, lock) {
  try {
    fs.writeStateJson('jobs/project.lock', { ...lock, heartbeatAt: new Date().toISOString() })
  } catch { /* best effort */ }
}

function releaseLock(fs, jobId) {
  try {
    const { lock } = readLock(fs)
    if (lock && lock.jobId === jobId) fs.removeStateFile('jobs/project.lock')
  } catch { /* best effort */ }
}

/** Public project-lock entry points shared by approval/rejection jobs. */
export function acquireProjectLock({ fs, now, jobId, sessionId }) {
  return acquireLock({ fs, now, jobId, sessionId })
}

export function releaseProjectLock(fs, jobId) {
  releaseLock(fs, jobId)
}

function evidenceRefKey(ref, sessionId) {
  return `${ref.sessionId ?? sessionId}|${ref.seqFrom}|${ref.seqTo}`
}

function mergeEvidence(existing, incoming, sessionId) {
  const merged = Array.isArray(existing) ? existing.map((item) => ({ ...item })) : []
  const known = new Set(merged.map((item) => evidenceRefKey(item, sessionId)))
  let changed = false
  for (const item of incoming) {
    const key = evidenceRefKey(item, sessionId)
    if (known.has(key)) continue
    known.add(key)
    merged.push({ kind: 'session', sessionId, seqFrom: item.seqFrom, seqTo: item.seqTo, ...(item.quote ? { quote: item.quote } : {}) })
    changed = true
  }
  return { evidence: merged, changed }
}

function uniqueId(base, existingIds) {
  if (!existingIds.has(base)) return base
  let n = 2
  while (existingIds.has(`${base}-${n}`)) n += 1
  return `${base}-${n}`
}

function currentTargetHash(fs, target) {
  const bytes = fs.readUserBytes(target, { maxBytes: 16 * 1024 * 1024 })
  return sha256(bytes)
}

function buildQuestionRecord({ existing, candidate, hint, sessionId, now, questionKey }) {
  const existingQuote = redactSensitive(String(existing.statement ?? '')).text
  const existingShort = Array.from(existingQuote).slice(0, 240).join('')
  const incomingShort = Array.from(candidate.statement).slice(0, 240).join('')
  const ranges = candidate.evidence.map((item) => `seq ${item.seqFrom}..${item.seqTo}`).join('、')
  const source = `decisions.md:${existing.line ?? '?'}`
  const prefix = hint?.question ? `${hint.question}\n` : '候选与现行口径可能冲突，请负责人确认以哪个为准。\n'
  return {
    id: `q-${compactStamp(now)}-${questionKey.slice(7, 11)}`,
    questionKey,
    status: 'open',
    question: `${prefix}旧口径：${existingShort}（${source}）\n新证据：${incomingShort}（session ${sessionId} ${ranges}）\n以哪个为准？`,
    existing: { itemId: existing.id ?? null, quote: existingShort, source },
    incoming: {
      quote: incomingShort,
      evidence: candidate.evidence.map((item) => ({ sessionId, seqFrom: item.seqFrom, seqTo: item.seqTo })),
    },
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    resolvedBy: null,
    resolution: null,
  }
}

function formatJobSummary(summaries) {
  const joined = summaries.map((item) => String(item ?? '').trim()).filter(Boolean).join(' ')
  return sanitizeForReport(joined, 800).text
}

/**
 * Reconcile validated chunk outputs against active decisions and existing
 * proposals/questions. Persists proposals/questions immediately; checkpoint
 * remains the caller's last step.
 */
export function reconcileCloseOutputs({
  fs,
  project,
  config,
  now,
  sessionId,
  jobId,
  processed,
  activeDecisions,
  existingProposals,
  questionsState,
  audit = () => {},
}) {
  const nowIso = now.toISOString()
  const proposals = existingProposals.map((item) => ({ ...item }))
  const questions = questionsState.questions.map((item) => ({ ...item }))
  const createdProposals = []
  const updatedProposals = []
  const duplicates = []
  const suppressed = []
  const deferred = []
  const dropped = []
  const createdQuestions = []
  const updatedQuestions = []
  const duplicateQuestions = []
  const sopSignals = []
  const summaries = []
  const hints = new Map()
  const candidates = []

  for (const { chunk, validated } of processed) {
    summaries.push(validated.summary)
    for (const hint of validated.conflictHints ?? []) hints.set(`${chunk.index}:${hint.candidateIndex}`, hint)
    for (const signal of validated.sopSignals ?? []) sopSignals.push({ ...signal, chunk: chunk.index })
    for (const item of validated.dropped ?? []) dropped.push({ chunk: chunk.index, ...item })
    for (const candidate of validated.candidates ?? []) candidates.push({ ...candidate, _chunkIndex: chunk.index })
  }
  const confidenceRank = { high: 0, medium: 1, low: 2 }
  candidates.sort((a, b) => (confidenceRank[a.confidence] ?? 3) - (confidenceRank[b.confidence] ?? 3)
    || b.evidence.length - a.evidence.length
    || a._chunkIndex - b._chunkIndex
    || a.index - b.index)

  const existingIds = new Set(proposals.map((item) => item.id))
  const questionIds = new Set(questions.map((item) => item.id))
  const maxPerClose = Math.max(1, Number(config.proposals?.maxPerClose ?? 8))
  const expireDays = Number(config.proposals?.expireDays ?? 14)

  for (const candidate of candidates) {
    const normStatement = normalizeForDedupe(candidate.statement)
    // 1) Duplicate of an active canonical decision: never create another proposal.
    const duplicateDecision = activeDecisions.find((item) => {
      const normExisting = normalizeForDedupe(item.statement)
      if (normExisting === normStatement) return true
      return normExisting.length >= 12 && normStatement.length >= 12
        && (normExisting.includes(normStatement) || normStatement.includes(normExisting))
    })
    if (duplicateDecision) {
      duplicates.push({ reason: 'existing_decision', existingId: duplicateDecision.id ?? null, line: duplicateDecision.line ?? null })
      continue
    }

    // 2) Conflict: question only; do not create a rule proposal while unresolved.
    const hint = hints.get(`${candidate._chunkIndex}:${candidate.index}`) ?? null
    const hintedExisting = hint ? activeDecisions.find((item) => item.id === hint.existingItemId) : null
    const heuristicExisting = hintedExisting ?? activeDecisions.find((item) => detectConflict(candidate.statement, item.statement)) ?? null
    if (heuristicExisting) {
      const existingKey = heuristicExisting.id ?? `decisions.md:${heuristicExisting.line ?? '?'}`
      const questionKey = sha256(`conflict|${existingKey}|${normStatement}`)
      const sameQuestion = questions.find((item) => item.questionKey === questionKey)
      const evidenceRefs = candidate.evidence.map((item) => ({ seqFrom: item.seqFrom, seqTo: item.seqTo }))
      if (sameQuestion) {
        if (sameQuestion.status === 'open') {
          const merged = mergeEvidence(sameQuestion.incoming?.evidence ?? [], evidenceRefs, sessionId).evidence.map((item) => ({
            sessionId: item.sessionId ?? sessionId, seqFrom: item.seqFrom, seqTo: item.seqTo,
          }))
          const previous = JSON.stringify(sameQuestion.incoming?.evidence ?? [])
          if (JSON.stringify(merged) !== previous) {
            sameQuestion.incoming = { ...(sameQuestion.incoming ?? {}), evidence: merged }
            sameQuestion.updatedAt = nowIso
            updatedQuestions.push(sameQuestion.id)
            audit('question.evidence_updated', { jobId, questionId: sameQuestion.id, existingItemId: heuristicExisting.id ?? null })
          } else {
            duplicateQuestions.push(sameQuestion.id)
          }
        } else {
          duplicateQuestions.push(sameQuestion.id)
        }
      } else {
        const question = buildQuestionRecord({ existing: heuristicExisting, candidate, hint, sessionId, now, questionKey })
        question.id = uniqueId(question.id, questionIds)
        questionIds.add(question.id)
        questions.push(question)
        createdQuestions.push(question.id)
        audit('question.created', { jobId, questionId: question.id, existingItemId: heuristicExisting.id ?? null, source: question.existing.source })
      }
      continue
    }

    const target = PROPOSAL_TARGETS[candidate.proposalType]
    const dedupeKey = dedupeKeyFor(candidate.proposalType, target, candidate.statement)
    const same = proposals.filter((item) => item.dedupeKey === dedupeKey)
    const pendingOrApproved = same.find((item) => item.status === 'pending' || item.status === 'approved')
    if (pendingOrApproved) {
      const merged = mergeEvidence(pendingOrApproved.evidence, candidate.evidence, sessionId)
      if (merged.changed) {
        pendingOrApproved.evidence = merged.evidence
        pendingOrApproved.updatedAt = nowIso
        fs.writeStateJson(`proposals/${pendingOrApproved.id}.json`, pendingOrApproved)
        fs.writeStateText(`proposals/${pendingOrApproved.id}.md`, renderProposalMarkdown(pendingOrApproved))
        updatedProposals.push(pendingOrApproved.id)
        audit('proposal.evidence_updated', { jobId, proposalId: pendingOrApproved.id, target })
      } else {
        duplicates.push({ reason: 'existing_pending', existingId: pendingOrApproved.id })
      }
      continue
    }
    const applied = same.find((item) => item.status === 'applied')
    if (applied) {
      duplicates.push({ reason: 'applied_proposal', existingId: applied.id })
      continue
    }
    const rejected = same.filter((item) => item.status === 'rejected')
    let previousRejection = null
    if (rejected.length > 0) {
      const latest = rejected[rejected.length - 1]
      // For rejection suppression, identical seq range + quote counts as the
      // same evidence even if it reappears in another session; a new range or
      // quote is independent enough to reopen.
      const oldEvidence = new Set((latest.evidence ?? []).map((item) => `${item.seqFrom}|${item.seqTo}|${item.quote ?? ''}`))
      const hasNewEvidence = candidate.evidence.some((item) => !oldEvidence.has(`${item.seqFrom}|${item.seqTo}|${item.quote ?? ''}`))
      if (!hasNewEvidence) {
        suppressed.push({ reason: 'rejected_same_evidence', existingId: latest.id, dedupeKey })
        continue
      }
      previousRejection = { id: latest.id, rejectedAt: latest.decidedAt ?? null, reason: latest.rejectionReason ?? null }
    }
    if (createdProposals.length >= maxPerClose) {
      deferred.push({ dedupeKey, title: Array.from(candidate.statement).slice(0, 80).join(''), reason: 'maxPerClose' })
      continue
    }
    let baseHash
    try {
      baseHash = currentTargetHash(fs, target)
    } catch (error) {
      dropped.push({ index: candidate.index, chunk: candidate._chunkIndex, reason: `target_unavailable:${error?.code ?? 'READ_FAILED'}` })
      continue
    }
    const baseId = `prop-${compactStamp(now)}-${dedupeKey.slice(7, 13)}`
    const id = uniqueId(baseId, existingIds)
    const content = buildProposalContent(candidate, { proposalId: id, sessionId, now })
    const title = Array.from(candidate.statement).slice(0, 60).join('')
    const ranges = candidate.evidence.map((item) => `${item.seqFrom}..${item.seqTo}`).join('、')
    const why = `会话 ${sessionId} seq ${ranges} 的增量候选（authority=${candidate.authority}，confidence=${candidate.confidence}）。${candidate.reason ? `候选理由：${candidate.reason}` : '模型未给出理由。'} 需负责人审阅；未批准前不生效。`
    const expiresAt = new Date(now.getTime() + expireDays * 86400000).toISOString()
    const proposal = {
      schemaVersion: 1,
      projectId: project.projectId,
      id,
      type: candidate.proposalType,
      title,
      status: 'pending',
      target: { path: target, baseHash, mustExist: true },
      change: { mode: 'append', content },
      why,
      evidence: candidate.evidence.map((item) => ({
        kind: 'session', sessionId, seqFrom: item.seqFrom, seqTo: item.seqTo, ...(item.quote ? { quote: item.quote } : {}),
      })),
      risk: 'medium',
      questions: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt,
      decidedAt: null,
      decidedBy: null,
      appliedAt: null,
      appliedHash: null,
      rejectionReason: null,
      dedupeKey,
      supersedes: [],
      previousRejection,
    }
    existingIds.add(id)
    proposals.push(proposal)
    createdProposals.push(id)
    fs.writeStateJson(`proposals/${id}.json`, proposal)
    fs.writeStateText(`proposals/${id}.md`, renderProposalMarkdown(proposal))
    audit('proposal.created', { jobId, proposalId: id, type: proposal.type, target, baseHash, risk: proposal.risk, dedupeKey })
  }

  return {
    proposals,
    questions,
    questionsState: { schemaVersion: 1, questions },
    result: {
      summary: formatJobSummary(summaries),
      createdProposals,
      updatedProposals,
      createdQuestions,
      updatedQuestions,
      duplicateQuestions,
      duplicates,
      suppressed,
      deferred,
      dropped,
      sopSignals,
    },
  }
}

function renderCloseReport({ project, job, chunks, processedCount, partial, remainingFromSeq }) {
  const lines = []
  const result = job.result
  lines.push(`# 收尾整理报告（${job.id}）`)
  lines.push('')
  lines.push('> 本报告是项目助理派生物，不是权威；未批准前本报告中的候选/提案均不生效。本次没有修改任何权威文件。')
  lines.push('')
  lines.push('## 覆盖与用量')
  lines.push('')
  lines.push(`- 会话：\`${job.sessionId}\``)
  lines.push(`- 冻结范围：seq ${job.coverage.fromSeq}..${job.coverage.upToSeq}；已处理到 seq ${job.coverage.processedToSeq ?? '—'}`)
  lines.push(`- 分块：计划 ${chunks.length} 块；已调用 ${job.usage.calls} 次；已处理 ${processedCount} 块；partial=${partial}`)
  if (remainingFromSeq !== null) lines.push(`- 未处理（下次续跑）：seq ${remainingFromSeq}..${job.coverage.upToSeq}`)
  lines.push(`- 模型：${job.model?.provider ?? '未知'} / ${job.model?.model ?? '未知'}；输入 tokens=${job.usage.inputTokens}，输出 tokens=${job.usage.outputTokens}`)
  lines.push(`- 生成时间：${job.finishedAt ?? job.startedAt}`)
  lines.push('')
  lines.push('## 事实摘要（模型提炼，未单独核实）')
  lines.push('')
  lines.push(result.summary || '（无）')
  lines.push('')
  lines.push('## 拟议权威变更（待审；不会自动生效）')
  lines.push('')
  if (result.createdProposals.length === 0 && result.updatedProposals.length === 0) {
    lines.push('本次没有新建或更新提案。')
  } else {
    for (const id of result.createdProposals) lines.push(`- 新建提案：\`${id}\`（pending；见 proposals/${id}.md）`)
    for (const id of result.updatedProposals) lines.push(`- 已有提案补充证据：\`${id}\``)
  }
  lines.push('')
  lines.push('## 冲突/澄清问题')
  lines.push('')
  if (result.createdQuestions.length === 0 && result.updatedQuestions.length === 0) {
    lines.push('本次没有新建/更新冲突问题。')
  } else {
    for (const id of result.createdQuestions) lines.push(`- 新建问题：\`${id}\`（open；见 state/questions.json）`)
    for (const id of result.updatedQuestions) lines.push(`- 已有问题补充证据：\`${id}\``)
  }
  lines.push('')
  lines.push('## 重复、抑制与延后')
  lines.push('')
  if (result.duplicates.length === 0 && result.suppressed.length === 0 && result.deferred.length === 0) {
    lines.push('无。')
  } else {
    for (const item of result.duplicates) lines.push(`- 重复：${item.reason}${item.existingId ? `（${item.existingId}）` : ''}`)
    for (const item of result.suppressed) lines.push(`- 拒绝后抑制：${item.existingId}（${item.reason}）`)
    for (const item of result.deferred) lines.push(`- 超出 maxPerClose 延后：${item.title}（${item.reason}）`)
  }
  lines.push('')
  lines.push('## SOP 观察（仅建议，不代表生效 SOP）')
  lines.push('')
  if (result.sopSignals.length === 0) {
    lines.push('无。')
  } else {
    for (const signal of result.sopSignals) {
      const ranges = (signal.evidence ?? []).map((item) => `${item.seqFrom}..${item.seqTo}`).join('、')
      lines.push(`- ${signal.title}（seq ${ranges}）${signal.successSignals?.length ? `；成功信号：${signal.successSignals.join('；')}` : ''}`)
    }
  }
  lines.push('')
  lines.push('## SOP 建议（跨独立会话；仅建议，不代表生效 SOP）')
  lines.push('')
  if (result.sopDiscoveryError) {
    lines.push(`- 本次未能更新 SOP 建议台账（${result.sopDiscoveryError}）；不影响提案/问题/检查点。`)
  } else {
    const suggestions = Array.isArray(result.sopSuggestions) ? result.sopSuggestions : []
    if (suggestions.length === 0) {
      lines.push('暂无。同一成功流程（归一化有序步骤一致、带成功信号）至少出现在 2 个独立会话后，才会显示“建议起草 SOP”；模型 processKey 仅作别名。')
    } else {
      for (const signal of suggestions) {
        const sessions = (signal.sessions ?? []).join('、')
        const evidence = (signal.evidence ?? []).slice(0, 4).map((item) => `${item.sessionId} seq ${item.seqFrom}..${item.seqTo}`).join('；')
        const aliases = Array.isArray(signal.processKeys) && signal.processKeys.length > 0 ? signal.processKeys.join('、') : signal.processKey
        lines.push(`- 建议起草 SOP：${signal.title}（模型 processKey 别名 ${aliases}；独立会话 ${signal.independentSessions} 个：${sessions}${evidence ? `；证据 ${evidence}` : ''}）`)
      }
    }
  }
  lines.push('')
  lines.push('> 建议只供负责人复核；不会自动生成提案、写 docs/SOP、进入 lookup/brief。需负责人显式 `/assistant sop <主题>`。')
  lines.push('')
  lines.push('## 被丢弃的候选（原因，不含敏感原值）')
  lines.push('')
  if (result.dropped.length === 0) {
    lines.push('无。')
  } else {
    for (const item of result.dropped) lines.push(`- 候选 #${item.index ?? '?'}：${item.reason}`)
  }
  lines.push('')
  lines.push('## 未覆盖/失败')
  lines.push('')
  if (partial) {
    lines.push(`- 本次为 partial：仍有范围 seq ${remainingFromSeq}..${job.coverage.upToSeq} 未处理；checkpoint 只推进到已完整处理的块。`)
  } else {
    lines.push('- 无（本次冻结范围已完整处理）。')
  }
  lines.push('')
  lines.push('> 负责人尚未批准。下一步应在审阅提案与冲突问题后由人决定；不得把本报告当作已生效规则。')
  lines.push('')
  return `${lines.join('\n')}\n`
}

/**
 * Run one close job for a session.
 * @param {object} input
 */
export async function runCloseJob({
  fs, project, config, sessionId, readSession, llm, now = new Date(), signal, audit = () => {},
  trigger = 'manual', prefetchedSnapshot = null, floorSeq = null,
}) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new AssistantError('SESSION_REQUIRED', '收尾整理需要当前会话 id；请在会话内运行 /assistant close。')
  if (typeof readSession !== 'function') throw new AssistantError('EVIDENCE_READER_UNAVAILABLE', '当前宿主未提供会话只读查询服务，无法读取会话增量。')
  if (!llm || typeof llm.complete !== 'function') throw new AssistantError('LLM_UNAVAILABLE', '当前宿主未提供可用的 LLM 服务，无法进行收尾提炼。')
  const nowIso = now.toISOString()
  const jobId = `job-close-${compactStamp(now)}-${randomUUID().slice(0, 6)}`
  let locked = false
  let lock = null
  let job = null
  const auditBestEffort = (event, extra) => { try { audit(event, extra) } catch { /* diagnostics/audit best effort inside runner; final writes still fail loud */ } }
  try {
    lock = acquireLock({ fs, now, jobId, sessionId })
    locked = true
    job = {
      schemaVersion: 1,
      id: jobId,
      projectId: project.projectId,
      kind: 'close',
      sessionId,
      trigger: trigger === 'auto' ? 'auto' : 'manual',
      status: 'running',
      startedAt: nowIso,
      finishedAt: null,
      durationMs: null,
      coverage: null,
      usage: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      model: null,
      result: null,
      error: null,
    }
    writeJob(fs, job)
    auditBestEffort('job.started', { jobId, sessionId })

    const checkpoints = loadCheckpointsState(fs)
    const previous = checkpoints.sessions[sessionId]
    const checkpointSeq = Number.isInteger(previous?.lastProcessedSeq) ? previous.lastProcessedSeq : -1
    // Auto close may start from a baseline captured when automatic
    // consolidation was first enabled. `floorSeq` is never persisted here as a
    // checkpoint until a job actually processes past it; manual close omits it.
    const lastProcessedSeq = Number.isInteger(floorSeq) && floorSeq > checkpointSeq ? floorSeq : checkpointSeq
    let snapshot
    try { snapshot = prefetchedSnapshot ?? await readSession(sessionId) } catch (error) {
      throw asAssistantError(error, 'SESSION_READ_FAILED', '无法读取会话增量：')
    }
    let incremental
    try { incremental = selectIncrementalEvents(snapshot, lastProcessedSeq) } catch (error) {
      throw asAssistantError(error, 'CHECKPOINT_INVALID', '检查点/会话范围无效：')
    }
    const baseCoverage = { fromSeq: incremental.fromSeq, toSeq: incremental.upToSeq, upToSeq: incremental.upToSeq, processedToSeq: null }

    if (incremental.rangeEmpty) {
      job = {
        ...job,
        status: 'skipped',
        finishedAt: nowIso,
        durationMs: now.getTime() - new Date(nowIso).getTime(),
        coverage: { ...baseCoverage, chunks: [], partial: false, remainingFromSeq: null },
        result: { summary: '', createdProposals: [], updatedProposals: [], createdQuestions: [], updatedQuestions: [], duplicateQuestions: [], duplicates: [], suppressed: [], deferred: [], dropped: [], sopSignals: [] },
      }
      writeJob(fs, job)
      auditBestEffort('job.skipped', { jobId, sessionId, reason: 'no_new_events', lastProcessedSeq, upToSeq: incremental.upToSeq })
      return { job, reportPath: null, skipped: true }
    }

    const collected = collectEvidence(incremental.events)
    if (collected.evidence.length === 0) {
      const lastEvent = snapshot.events.find((event) => event.seq === incremental.upToSeq)
      const cpEntry = {
        lastProcessedSeq: incremental.upToSeq,
        lastProcessedEventHash: lastEvent ? sha256(JSON.stringify(lastEvent)) : null,
        covered: [...(previous?.covered ?? []), { from: incremental.fromSeq, to: incremental.upToSeq }],
        status: 'complete',
        lastJobId: jobId,
        updatedAt: nowIso,
      }
      fs.writeStateJson('state/checkpoints.json', { ...checkpoints, sessions: { ...checkpoints.sessions, [sessionId]: cpEntry } })
      job = {
        ...job,
        status: 'succeeded',
        finishedAt: nowIso,
        coverage: { ...baseCoverage, processedToSeq: incremental.upToSeq, chunks: [], partial: false, remainingFromSeq: null },
        result: { summary: '', createdProposals: [], updatedProposals: [], createdQuestions: [], updatedQuestions: [], duplicateQuestions: [], duplicates: [], suppressed: [], deferred: [], dropped: [], sopSignals: [], note: 'no_evidence_events' },
      }
      writeJob(fs, job)
      auditBestEffort('checkpoint.advanced', { jobId, sessionId, lastProcessedSeq: incremental.upToSeq, status: 'complete', note: 'no_evidence_events' })
      auditBestEffort('job.completed', { jobId, sessionId, status: 'succeeded', calls: 0, proposals: 0, questions: 0 })
      return { job, reportPath: null, skipped: false }
    }

    let canonical
    try { canonical = loadCanonicalSources({ fs, config, now }) } catch (error) {
      throw asAssistantError(error, 'CANONICAL_READ_FAILED', '无法读取当前权威材料：')
    }
    const activeDecisions = canonical.decisions.items.filter((item) => item.active).map((item) => ({
      id: item.id, title: item.title, statement: item.statement, line: item.line,
    }))
    const existingProposals = loadProposals(fs, config.stateDir)
    const questionsState = loadQuestionsState(fs)
    const promptDecisions = activeDecisions.slice(0, 40)
    const promptProposals = existingProposals.slice(0, 40).map((item) => ({ dedupeKey: item.dedupeKey, title: item.title, status: item.status }))
    const emptyChunk = { fromSeq: incremental.fromSeq, toSeq: incremental.upToSeq, includedSeqs: [], evidence: [] }
    const basePrompt = buildClosePrompt({ project, sessionId, chunk: emptyChunk, existingDecisions: promptDecisions, existingProposals: promptProposals })
    const maxInputTokens = Math.max(512, Number(config.consolidation?.maxInputTokens ?? 16000))
    const baseTokens = estimateTokens(CLOSE_SYSTEM_PROMPT) + estimateTokens(basePrompt)
    const maxEvidenceTokens = Math.floor(maxInputTokens - baseTokens - 48)
    if (maxEvidenceTokens < 200) {
      throw new AssistantError('LLM_INPUT_BUDGET_TOO_SMALL', `consolidation.maxInputTokens=${maxInputTokens} 不足以容纳提示词骨架与证据；请增大预算或减少现有口径。`)
    }
    const plan = planChunks(collected.evidence, { maxEvidenceTokens })
    if (plan.overBudget) throw new AssistantError('EVIDENCE_TOO_LARGE', '单条证据超过本次输入预算；未截断丢弃，请提高 maxInputTokens 或先人工处理该会话。')
    const rawChunks = plan.chunks
    let previousTo = incremental.fromSeq - 1
    const chunks = rawChunks.map((chunk, index) => {
      const fromSeq = index === 0 ? incremental.fromSeq : previousTo + 1
      const toSeq = index === rawChunks.length - 1 ? incremental.upToSeq : chunk.evidence[chunk.evidence.length - 1].seq
      previousTo = toSeq
      return { index, evidence: chunk.evidence, tokens: chunk.tokens, fromSeq, toSeq, includedSeqs: chunk.evidence.map((item) => item.seq) }
    })
    const maxCalls = Math.max(1, Number(config.consolidation?.maxCallsPerJob ?? 4))
    const maxOutputTokens = Math.max(64, Number(config.consolidation?.maxOutputTokens ?? 2048))
    const temperature = Number.isFinite(Number(config.consolidation?.temperature)) ? Number(config.consolidation.temperature) : 0.1
    const modelOverride = config.consolidation?.model ?? null

    let callsUsed = 0
    // Accumulate directly into the persisted job object. The failure branch
    // below spreads `job`, so calls/tokens already consumed by a failed job
    // (including validation/truncation failures) must be visible there too.
    const usage = job.usage
    let lastProvider = null
    let lastModel = null
    const processed = []
    for (const chunk of chunks) {
      if (callsUsed >= maxCalls) break
      let validated = null
      let lastError = null
      for (let attempt = 1; attempt <= MAX_CALL_ATTEMPTS_PER_CHUNK; attempt++) {
        if (callsUsed >= maxCalls) break
        if (signal?.aborted) throw new AssistantError('ABORTED', '收尾整理已取消；检查点未推进。')
        heartbeat(fs, lock)
        const retryNote = lastError ? String(lastError.message ?? lastError).slice(0, 180) : null
        const prompt = buildClosePrompt({ project, sessionId, chunk, existingDecisions: promptDecisions, existingProposals: promptProposals, retryNote })
        if (estimateTokens(CLOSE_SYSTEM_PROMPT) + estimateTokens(prompt) > maxInputTokens) {
          throw new AssistantError('LLM_PROMPT_OVER_BUDGET', `第 ${chunk.index + 1} 块提示词超过 maxInputTokens=${maxInputTokens}；未发送。`)
        }
        callsUsed += 1
        usage.calls = callsUsed
        const startedMs = Date.now()
        let response
        try {
          response = await llm.complete({
            system: CLOSE_SYSTEM_PROMPT,
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
            maxTokens: maxOutputTokens,
            temperature,
            model: modelOverride,
            signal,
            purpose: 'project-assistant-close',
          })
        } catch (error) {
          lastError = asAssistantError(error, 'LLM_CALL_FAILED', '模型调用失败：')
          const failedUsage = usageFromError(error) ?? usageFromError(lastError)
          if (failedUsage !== null) {
            usage.inputTokens += failedUsage.inputTokens
            usage.outputTokens += failedUsage.outputTokens
            usage.totalTokens += failedUsage.totalTokens
          }
          auditBestEffort('llm.call', {
            jobId, sessionId, chunk: chunk.index, attempt, ok: false, errorCode: lastError.code,
            inputTokens: failedUsage?.inputTokens ?? 0, outputTokens: failedUsage?.outputTokens ?? 0,
            durationMs: Date.now() - startedMs,
          })
          if (signal?.aborted || lastError.code === 'ABORTED') throw new AssistantError('ABORTED', '收尾整理已取消；检查点未推进。')
          if (attempt >= MAX_CALL_ATTEMPTS_PER_CHUNK) break
          continue
        }
        const u = response?.usage ?? {}
        const inTok = Number.isFinite(u.inputTokens) ? u.inputTokens : 0
        const outTok = Number.isFinite(u.outputTokens) ? u.outputTokens : 0
        usage.inputTokens += inTok
        usage.outputTokens += outTok
        usage.totalTokens += inTok + outTok
        lastProvider = response?.provider ?? lastProvider
        lastModel = response?.model ?? lastModel
        try {
          const parsed = parseCloseJson(response?.text ?? '')
          validated = validateCloseOutput(parsed, { chunk, snapshot, sessionId })
          auditBestEffort('llm.call', {
            jobId, sessionId, chunk: chunk.index, attempt, ok: true,
            provider: response?.provider ?? null, model: response?.model ?? null,
            inputTokens: inTok, outputTokens: outTok, durationMs: Date.now() - startedMs,
            finishReason: response?.finishReason ?? null,
          })
          break
        } catch (error) {
          lastError = asAssistantError(error, 'LLM_VALIDATION_FAILED', '模型输出校验失败：')
          auditBestEffort('llm.call', {
            jobId, sessionId, chunk: chunk.index, attempt, ok: false,
            provider: response?.provider ?? null, model: response?.model ?? null,
            inputTokens: inTok, outputTokens: outTok, durationMs: Date.now() - startedMs,
            errorCode: lastError.code,
          })
          if (attempt >= MAX_CALL_ATTEMPTS_PER_CHUNK) break
        }
      }
      if (validated === null) {
        throw new AssistantError(lastError?.code ?? 'LLM_VALIDATION_FAILED', `收尾整理失败（第 ${chunk.index + 1} 块）：${lastError?.message ?? '模型输出无效'}；检查点未推进。`)
      }
      processed.push({ chunk, validated })
    }
    if (processed.length === 0) {
      throw new AssistantError('LLM_CALL_BUDGET', '未完成任何块（调用预算/取消）；检查点未推进。')
    }
    const lastChunk = processed[processed.length - 1].chunk
    const partial = processed.length < chunks.length
    const remainingFromSeq = partial ? chunks[processed.length].fromSeq : null
    const nextChunk = processed.length < chunks.length ? chunks[processed.length] : null

    const reconciled = reconcileCloseOutputs({
      fs, project, config, now, sessionId, jobId, processed,
      activeDecisions, existingProposals, questionsState, audit: auditBestEffort,
    })
    try {
      const discovery = recordSopSignals({
        fs, now, jobId, sessionId, signals: reconciled.result.sopSignals ?? [],
      })
      reconciled.result.sopSuggestions = discovery.suggestions
      reconciled.result.sopSuggestionsNew = discovery.newSuggestions
      if (discovery.newSuggestions.length > 0) {
        auditBestEffort('sop.suggestion.created', { jobId, ids: discovery.newSuggestions.map((item) => item.id), count: discovery.newSuggestions.length })
      }
    } catch (error) {
      const code = error instanceof AssistantError ? error.code : 'SOP_DISCOVERY_FAILED'
      reconciled.result.sopDiscoveryError = code
      reconciled.result.sopSuggestions = []
      reconciled.result.sopSuggestionsNew = []
      auditBestEffort('sop.discovery.failed', { jobId, errorCode: code })
    }
    if (reconciled.questions.length > 0 || questionsState.questions.length > 0) {
      fs.writeStateJson('state/questions.json', { schemaVersion: 1, questions: reconciled.questions })
    }
    const reportPath = `reports/close-${jobId}.md`
    const coverage = {
      ...baseCoverage,
      processedToSeq: lastChunk.toSeq,
      chunks: chunks.map((chunk) => ({
        index: chunk.index,
        fromSeq: chunk.fromSeq,
        toSeq: chunk.toSeq,
        includedSeqs: chunk.includedSeqs,
        tokens: chunk.tokens,
      })),
      partial,
      remainingFromSeq,
    }
    const finishedAt = new Date().toISOString()
    job = {
      ...job,
      status: 'succeeded',
      finishedAt,
      durationMs: Math.max(0, Date.now() - new Date(job.startedAt).getTime()),
      model: { provider: lastProvider, model: lastModel },
      usage,
      coverage,
      result: reconciled.result,
    }
    fs.writeStateText(reportPath, renderCloseReport({ project, job, chunks, processedCount: processed.length, partial, remainingFromSeq }))
    writeJob(fs, job)
    auditBestEffort('job.completed', {
      jobId, sessionId, status: 'succeeded', partial,
      fromSeq: incremental.fromSeq, processedToSeq: lastChunk.toSeq, upToSeq: incremental.upToSeq,
      calls: usage.calls, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      proposalsCreated: reconciled.result.createdProposals.length,
      proposalsUpdated: reconciled.result.updatedProposals.length,
      questionsCreated: reconciled.result.createdQuestions.length,
      dropped: reconciled.result.dropped.length,
    })

    const lastEvent = snapshot.events.find((event) => event.seq === lastChunk.toSeq)
    const previousCovered = Array.isArray(previous?.covered) ? previous.covered : []
    const cpEntry = {
      lastProcessedSeq: lastChunk.toSeq,
      lastProcessedEventHash: lastEvent ? sha256(JSON.stringify(lastEvent)) : null,
      covered: [...previousCovered, { from: incremental.fromSeq, to: lastChunk.toSeq }],
      status: partial ? 'partial' : 'complete',
      lastJobId: jobId,
      updatedAt: new Date().toISOString(),
    }
    fs.writeStateJson('state/checkpoints.json', { ...checkpoints, sessions: { ...checkpoints.sessions, [sessionId]: cpEntry } })
    auditBestEffort('checkpoint.advanced', { jobId, sessionId, lastProcessedSeq: lastChunk.toSeq, status: cpEntry.status })
    return { job, reportPath, skipped: false }
  } catch (error) {
    const failure = asAssistantError(error, 'CLOSE_FAILED', '收尾整理失败：')
    if (job !== null && locked) {
      const failedJob = {
        ...job,
        status: 'failed',
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - new Date(job.startedAt).getTime()),
        error: { code: failure.code, message: String(failure.message ?? failure).slice(0, 300) },
      }
      try { writeJob(fs, failedJob) } catch { /* keep original failure */ }
      // Let the auto scheduler account for tokens already consumed by a
      // failed attempt without re-reading job files.
      if (failure && typeof failure === 'object') {
        failure.details = { ...(failure.details ?? {}), job: failedJob }
      }
      auditBestEffort('job.failed', { jobId: failedJob.id, sessionId, errorCode: failure.code })
    }
    throw failure
  } finally {
    if (locked) releaseLock(fs, jobId)
  }
}
