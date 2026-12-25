/**
 * S4 human approval / rejection runner.
 *
 * Only the human `/assistant approve|reject` command path calls this module.
 * There is no model tool, no LLM call and no automatic trigger here.
 *
 * approve: pending -> approved -> applied, with an exclusive project lock,
 * current baseHash re-check, backup + verify, same-directory temp + atomic
 * replace, read-back verification, proposal/job updates and audit events.
 * Any failure leaves/reverts the target at its old bytes and marks the
 * proposal stale or failed; it never reports applied on failure.
 */
import { randomUUID } from 'node:crypto'
import { AssistantError } from './errors.js'
import { sha256 } from './project-fs.js'
import { buildAppendBytes } from './approval-encoding.js'
import { renderProposalMarkdown, sanitizeForReport } from './close-protocol.js'
import { parseSop } from './canonical-parser.js'
import { activateSopMarkdown, nextSopVersion, normalizeSopVersion, validateSopDraft } from './sop.js'
import {
  acquireProjectLock,
  loadProposals,
  releaseProjectLock,
} from './close-runner.js'

export const APPROVAL_TARGETS = Object.freeze(['decisions.md', 'handoff.md'])
export const APPROVAL_TYPES = Object.freeze(['append_decision', 'update_handoff', 'create_sop', 'update_sop'])
const MAX_TARGET_BYTES = 16 * 1024 * 1024

function compactStamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-').replace('Z', '')
}

function validProposalId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(id)
}

function jobIdFor(kind, now) {
  return `job-${kind}-${compactStamp(now)}-${randomUUID().slice(0, 6)}`
}

function writeProposalFiles(fs, proposal) {
  fs.writeStateJson(`proposals/${proposal.id}.json`, proposal)
  fs.writeStateText(`proposals/${proposal.id}.md`, renderProposalMarkdown(proposal))
}

export function loadProposal(fs, proposalId) {
  if (!validProposalId(proposalId)) throw new AssistantError('PROPOSAL_ID_INVALID', `提案 ID 无效：${String(proposalId ?? '').slice(0, 80)}`)
  let proposal
  try {
    proposal = fs.readStateJson(`proposals/${proposalId}.json`, null)
  } catch (error) {
    if (error instanceof AssistantError && (error.code === 'STATE_CORRUPT' || error.code === 'STATE_READ_FAILED' || error.code === 'STATE_NOT_FOUND')) {
      throw new AssistantError('PROPOSAL_STORE_CORRUPT', `无法读取提案 ${proposalId}：${error.code}`)
    }
    throw error
  }
  if (proposal === null || proposal === undefined) throw new AssistantError('PROPOSAL_NOT_FOUND', `提案不存在：${proposalId}`)
  if (typeof proposal !== 'object' || Array.isArray(proposal) || proposal.id !== proposalId) {
    throw new AssistantError('PROPOSAL_STORE_CORRUPT', `提案文件与 ID 不一致：${proposalId}`)
  }
  return proposal
}

/** List proposals and per-status counts; status=all returns everything. */
export function listProposalSummaries(fs, stateDir, status = 'pending') {
  const all = loadProposals(fs, stateDir)
  const counts = {}
  for (const proposal of all) counts[proposal.status] = (counts[proposal.status] ?? 0) + 1
  const selected = status === 'all' ? all : all.filter((proposal) => proposal.status === status)
  return { proposals: selected, counts, total: all.length }
}

/** Read-only target hash comparison used by `/assistant show`. */
export function inspectProposalTarget(fs, proposal) {
  const target = proposal?.target?.path
  if (typeof target !== 'string' || target === '') return { exists: false, matchesBaseHash: false, reason: 'NO_TARGET' }
  const newFileProposal = proposal?.change?.mode === 'new_file' || proposal?.type === 'create_sop'
  if (newFileProposal) {
    try {
      const bytes = fs.readUserBytes(target, { maxBytes: MAX_TARGET_BYTES })
      return { exists: true, currentHash: sha256(bytes), matchesBaseHash: false, newFile: false, reason: 'TARGET_EXISTS' }
    } catch (error) {
      if (error instanceof AssistantError && error.code === 'NOT_FOUND') {
        return { exists: false, matchesBaseHash: false, newFile: true, reason: 'NEW_FILE' }
      }
      return { exists: false, matchesBaseHash: false, newFile: false, reason: error?.code ?? 'READ_FAILED' }
    }
  }
  try {
    const bytes = fs.readUserBytes(target, { maxBytes: MAX_TARGET_BYTES })
    const currentHash = sha256(bytes)
    return { exists: true, currentHash, matchesBaseHash: currentHash === proposal.target.baseHash }
  } catch (error) {
    return { exists: false, matchesBaseHash: false, reason: error?.code ?? 'READ_FAILED' }
  }
}

function createBackup(fs, target, oldBytes, now, oldHash) {
  const flat = target.replace(/[\\/]+/g, '__')
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    const rel = `backups/${flat}@${compactStamp(now)}${attempt === 1 ? '' : `-${attempt}`}.bak`
    try {
      fs.createStateBytesExclusive(rel, oldBytes)
    } catch (error) {
      if (error instanceof AssistantError && error.code === 'STATE_EXISTS') continue
      throw new AssistantError('BACKUP_FAILED', `写入备份失败：${error?.message ?? error}`)
    }
    let readBack
    try { readBack = fs.readStateBytes(rel) } catch (error) {
      throw new AssistantError('BACKUP_VERIFY_FAILED', `回读备份失败：${error?.message ?? error}`)
    }
    if (sha256(readBack) !== oldHash) throw new AssistantError('BACKUP_VERIFY_FAILED', '备份回读哈希与原目标不一致，已中止应用。')
    return { path: rel, hash: oldHash, bytes: oldBytes.length }
  }
  throw new AssistantError('BACKUP_FAILED', '无法生成不冲突的备份文件名，已中止应用。')
}

function restoreOldTarget(fs, target, oldBytes) {
  try {
    fs.writeUserBytesAtomic(target, oldBytes)
    const readBack = fs.readUserBytes(target, { maxBytes: MAX_TARGET_BYTES })
    return sha256(readBack) === sha256(oldBytes)
  } catch {
    return false
  }
}

function sanitizeText(text, maxChars) {
  return sanitizeForReport(String(text ?? ''), maxChars).text
}

function isSopTargetAllowed(config, target) {
  if (typeof target !== 'string' || target === '' || target.includes('\\') || target.includes('//')) return false
  const dir = String(config?.sop?.dir ?? 'docs/SOP').replaceAll('\\', '/').replace(/\/+$/, '')
  if (!target.startsWith(`${dir}/`)) return false
  if (!/^(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.md$/i.test(target)) return false
  if (target.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return false
  if (target === config?.stateDir || target.startsWith(`${config?.stateDir}/`)) return false
  return true
}

/**
 * S5 human-only SOP approval. create_sop creates a new file under sop.dir;
 * update_sop replaces an existing SOP after the normal baseHash + backup
 * checks. The draft must still pass the deterministic static check; its
 * metadata is switched draft -> active only when the approved bytes are written.
 */
async function applySopApprove({ fs, project, config, proposal, job, now, nowIso, actor, commandId, confirm, audit }) {
  const failProposal = (code, reason, status = 'failed', extra = {}) => {
    proposal.status = status
    if (status === 'stale') { proposal.staleReason = extra.staleReason ?? code; proposal.staleAt = nowIso }
    if (status === 'failed') { proposal.failureCode = code; proposal.failedReason = reason; proposal.failedAt = nowIso }
    proposal.updatedAt = nowIso
    writeProposalFiles(fs, proposal)
    audit(status === 'stale' ? 'proposal.stale' : 'proposal.failed', { jobId: job.id, proposalId: proposal.id, target: proposal.target?.path ?? null, errorCode: code, reason: extra.staleReason ?? code, commandId })
  }
  const isCreate = proposal.type === 'create_sop'
  const target = proposal.target?.path
  const expectedMode = isCreate ? 'new_file' : 'replace_file'
  if (!isSopTargetAllowed(config, target) || proposal.change?.mode !== expectedMode || typeof proposal.change?.content !== 'string' || proposal.change.content.trim() === '') {
    failProposal('UNSUPPORTED_CHANGE', 'SOP 提案只允许 create_sop/new_file 或 update_sop/replace_file，且目标必须在 sop.dir 下。')
    throw new AssistantError('UNSUPPORTED_CHANGE', '该 SOP 提案的目标或变更类型不受支持；未修改任何文件。')
  }
  const expectedId = String(proposal.sop?.id ?? '').trim()
  if (!/^SOP-[A-Za-z0-9_-]+$/i.test(expectedId)) {
    failProposal('SOP_PROPOSAL_INVALID', 'SOP 提案缺少有效的 SOP 编号，未应用。')
    throw new AssistantError('SOP_PROPOSAL_INVALID', 'SOP 提案缺少有效的 SOP 编号，未应用。')
  }
  let draftVersion = '0.1'
  let targetVersion = '1.0'
  let oldVersion = null
  if (!isCreate) {
    let preflightBytes
    try { preflightBytes = fs.readUserBytes(target, { maxBytes: MAX_TARGET_BYTES }) } catch (error) {
      const missing = error instanceof AssistantError && error.code === 'NOT_FOUND'
      failProposal(missing ? 'TARGET_MISSING' : 'TARGET_READ_FAILED', missing ? '目标 SOP 文件不存在。' : `无法读取目标 SOP：${error?.message ?? error}`, missing ? 'stale' : 'failed')
      throw new AssistantError(missing ? 'TARGET_MISSING' : 'TARGET_READ_FAILED', missing ? '提案目标 SOP 文件不存在，已标 stale；未写入。' : `无法读取目标 SOP：${error?.message ?? error}`)
    }
    const preflightHash = sha256(preflightBytes)
    if (preflightHash !== proposal.target?.baseHash) {
      proposal.expectedBaseHash = proposal.target?.baseHash
      proposal.actualHashAtStale = preflightHash
      failProposal('PROPOSAL_STALE', `目标 SOP ${target} 已被外部改动（期望 baseHash 不符）；已标 stale，未覆盖。`, 'stale', { staleReason: 'base_hash_mismatch' })
      throw new AssistantError('PROPOSAL_STALE', `目标 SOP ${target} 已被外部改动（期望 baseHash 不符）；已标 stale，保留当前文件，未覆盖。`)
    }
    let preflightText
    try { preflightText = new TextDecoder('utf-8', { fatal: true }).decode(preflightBytes) } catch {
      failProposal('UNSUPPORTED_ENCODING', '旧 SOP 不是有效 UTF-8 文本，无法安全替换。')
      throw new AssistantError('UNSUPPORTED_ENCODING', '旧 SOP 不是有效 UTF-8 文本，未替换。')
    }
    const preflightSop = parseSop(preflightText, target)
    if (preflightSop.active !== true || String(preflightSop.id).toUpperCase() !== expectedId.toUpperCase()) {
      failProposal('SOP_TARGET_MISMATCH', `更新目标不是 active 的 ${expectedId}，拒绝替换。`)
      throw new AssistantError('SOP_TARGET_MISMATCH', `更新目标不是 active 的 ${expectedId}，未替换。`)
    }
    const baseVersion = normalizeSopVersion(proposal.sop?.baseVersion)
    if (baseVersion === null || normalizeSopVersion(preflightSop.version) !== baseVersion) {
      failProposal('SOP_VERSION_INVALID', `旧 SOP 版本与提案 baseVersion 不一致（期望 ${proposal.sop?.baseVersion ?? '?'}，实际 ${preflightSop.version ?? '?'}）。`)
      throw new AssistantError('SOP_VERSION_INVALID', '旧 SOP 版本与提案不一致，未替换。')
    }
    const nextVersion = nextSopVersion(baseVersion)
    if (nextVersion === null || normalizeSopVersion(proposal.sop?.targetVersion) !== nextVersion || normalizeSopVersion(proposal.sop?.version) !== nextVersion) {
      failProposal('SOP_VERSION_INVALID', `更新提案的版本字段无效（baseVersion ${baseVersion}，期望 targetVersion ${nextVersion ?? '?'}，实际 ${proposal.sop?.targetVersion ?? '?'}）。`)
      throw new AssistantError('SOP_VERSION_INVALID', '更新提案的版本字段无效，未替换。')
    }
    oldVersion = baseVersion
    draftVersion = nextVersion
    targetVersion = nextVersion
  }
  const sopCheck = validateSopDraft({
    markdown: proposal.change.content, fields: proposal.sop?.fields ?? null, fs, config,
    expectedId, expectedVersion: draftVersion,
  })
  if (!sopCheck.ok) {
    failProposal('SOP_STATIC_CHECK_FAILED', `SOP 静态检查未通过：${sopCheck.errors.join('；')}`)
    throw new AssistantError('SOP_STATIC_CHECK_FAILED', `SOP 静态检查未通过：${sopCheck.errors.join('；')}`)
  }
  let activated
  try { activated = activateSopMarkdown(proposal.change.content, { now, version: targetVersion, draftVersion }) } catch (error) {
    failProposal('SOP_ACTIVATION_FAILED', error?.message ?? String(error))
    throw error instanceof AssistantError ? error : new AssistantError('SOP_ACTIVATION_FAILED', String(error))
  }
  const activatedSop = parseSop(activated, target ?? `${expectedId}.md`)
  if (activatedSop.active !== true || String(activatedSop.id).toUpperCase() !== expectedId.toUpperCase() || normalizeSopVersion(activatedSop.version) !== targetVersion) {
    failProposal('SOP_ACTIVATION_FAILED', '激活后的 SOP 元数据校验未通过（active/编号/版本）。')
    throw new AssistantError('SOP_ACTIVATION_FAILED', '激活后的 SOP 元数据校验未通过；未写入。')
  }
  const newBytes = Buffer.from(activated, 'utf8')
  const newHash = sha256(newBytes)
  let oldBytes = null
  let oldHash = null
  if (isCreate) {
    let exists = false
    try { fs.readUserBytes(target, { maxBytes: 1 }); exists = true } catch (error) {
      if (!(error instanceof AssistantError && (error.code === 'NOT_FOUND' || error.code === 'FILE_TOO_LARGE'))) {
        failProposal('TARGET_READ_FAILED', `无法检查新文件目标：${error?.message ?? error}`)
        throw error instanceof AssistantError ? error : new AssistantError('TARGET_READ_FAILED', String(error))
      }
      exists = error?.code === 'FILE_TOO_LARGE'
    }
    if (exists) {
      failProposal('PROPOSAL_STALE', `目标 ${target} 已存在；新建 SOP 提案不会覆盖，已标 stale。`, 'stale', { staleReason: 'target_exists' })
      throw new AssistantError('PROPOSAL_STALE', `目标 ${target} 已存在；新建 SOP 提案不会覆盖，已标 stale；请重新起草或改用更新提案。`)
    }
  } else {
    try { oldBytes = fs.readUserBytes(target, { maxBytes: MAX_TARGET_BYTES }) } catch (error) {
      const missing = error instanceof AssistantError && error.code === 'NOT_FOUND'
      failProposal(missing ? 'TARGET_MISSING' : 'TARGET_READ_FAILED', missing ? '目标 SOP 文件不存在。' : `无法读取目标 SOP：${error?.message ?? error}`, missing ? 'stale' : 'failed')
      throw new AssistantError(missing ? 'TARGET_MISSING' : 'TARGET_READ_FAILED', missing ? '提案目标 SOP 文件不存在，已标 stale；未写入。' : `无法读取目标 SOP：${error?.message ?? error}`)
    }
    oldHash = sha256(oldBytes)
    if (oldHash !== proposal.target.baseHash) {
      proposal.expectedBaseHash = proposal.target.baseHash
      proposal.actualHashAtStale = oldHash
      failProposal('PROPOSAL_STALE', `目标 SOP ${target} 已被外部改动（期望 baseHash 不符）；已标 stale，未覆盖。`, 'stale', { staleReason: 'base_hash_mismatch' })
      throw new AssistantError('PROPOSAL_STALE', `目标 SOP ${target} 已被外部改动（期望 baseHash 不符）；已标 stale，保留当前文件，未覆盖。`)
    }
  }
  proposal.status = 'approved'
  proposal.decidedAt = nowIso
  proposal.decidedBy = actor
  proposal.decisionCommandId = commandId
  proposal.confirmation = confirm !== '' ? confirm : null
  proposal.updatedAt = nowIso
  writeProposalFiles(fs, proposal)
  audit('proposal.approved', {
    jobId: job.id, proposalId: proposal.id, target, changeType: proposal.type,
    baseHash: proposal.target.baseHash, risk: proposal.risk ?? null, confirmProvided: confirm !== '', commandId, actor,
  })

  let backup = null
  if (!isCreate) {
    try { backup = createBackup(fs, target, oldBytes, now, oldHash) } catch (error) {
      failProposal(error instanceof AssistantError ? error.code : 'BACKUP_FAILED', error?.message ?? String(error))
      throw error instanceof AssistantError ? error : new AssistantError('BACKUP_FAILED', String(error))
    }
    proposal.backupPath = backup.path
    proposal.backupHash = backup.hash
    proposal.updatedAt = nowIso
    writeProposalFiles(fs, proposal)
    audit('backup.created', { jobId: job.id, proposalId: proposal.id, target, backupPath: backup.path, backupHash: backup.hash, targetHash: oldHash })
  }

  try {
    if (isCreate) fs.writeUserNewBytesAtomic(target, newBytes)
    else fs.writeUserBytesAtomic(target, newBytes)
  } catch (error) {
    if (isCreate) { try { fs.removeUserFile(target) } catch { /* may not exist */ } }
    else if (oldBytes !== null) { try { restoreOldTarget(fs, target, oldBytes) } catch { /* best effort */ } }
    failProposal('WRITE_FAILED', `写入 SOP 文件失败：${error?.message ?? error}`)
    throw new AssistantError('WRITE_FAILED', `写入 SOP 文件失败（未标记 applied）：${error?.message ?? error}`)
  }

  let written
  try { written = fs.readUserBytes(target, { maxBytes: MAX_TARGET_BYTES }) } catch (error) {
    if (isCreate) { try { fs.removeUserFile(target) } catch { /* best effort */ } }
    else if (oldBytes !== null) { try { restoreOldTarget(fs, target, oldBytes) } catch { /* best effort */ } }
    failProposal('VERIFY_FAILED', `写入 SOP 后回读失败：${error?.message ?? error}`)
    throw new AssistantError('VERIFY_FAILED', `写入 SOP 后无法回读（未标记 applied）：${error?.message ?? error}`)
  }
  const writtenHash = sha256(written)
  if (writtenHash !== newHash) {
    if (isCreate) { try { fs.removeUserFile(target) } catch { /* best effort */ } }
    else if (oldBytes !== null) { try { restoreOldTarget(fs, target, oldBytes) } catch { /* best effort */ } }
    failProposal('VERIFY_FAILED', `写入 SOP 后回读哈希不一致（期望 ${newHash}，实际 ${writtenHash}）`)
    throw new AssistantError('VERIFY_FAILED', '写入 SOP 后回读哈希不一致；已尝试回滚，未标记 applied。')
  }

  proposal.status = 'applied'
  proposal.appliedAt = nowIso
  proposal.appliedHash = writtenHash
  proposal.encoding = 'utf-8'
  proposal.eol = 'LF'
  proposal.changeType = proposal.type
  proposal.sopActivated = true
  if (proposal.sop && typeof proposal.sop === 'object') {
    proposal.sop = {
      ...proposal.sop, status: 'active', version: targetVersion,
      ...(isCreate ? {} : { previousVersion: oldVersion }),
      activatedAt: nowIso, activatedBy: actor, activatedCommandId: commandId,
    }
  }
  proposal.updatedAt = nowIso
  writeProposalFiles(fs, proposal)
  const result = {
    proposal, job, backupPath: backup?.path ?? null, oldHash, newHash: writtenHash,
    encoding: 'utf-8', eol: 'LF', addedLeadingNewline: false, changeType: proposal.type,
    sopId: proposal.sop?.id ?? null, version: targetVersion, previousVersion: isCreate ? null : oldVersion,
  }
  audit('proposal.applied', {
    jobId: job.id, proposalId: proposal.id, target, changeType: proposal.type, sopId: proposal.sop?.id ?? null,
    version: targetVersion, previousVersion: isCreate ? null : oldVersion,
    oldHash, newHash: writtenHash, backupPath: backup?.path ?? null, backupHash: backup?.hash ?? null,
    encoding: 'utf-8', eol: 'LF', commandId, actor,
  })
  const completedJob = {
    ...job, status: 'succeeded', finishedAt: nowIso, durationMs: 0,
    result: { proposalId: proposal.id, target, changeType: proposal.type, sopId: proposal.sop?.id ?? null, version: targetVersion, previousVersion: isCreate ? null : oldVersion, oldHash, newHash: writtenHash, backupPath: backup?.path ?? null, backupHash: backup?.hash ?? null, encoding: 'utf-8', eol: 'LF' },
  }
  fs.writeStateJson(`jobs/${job.id}.json`, completedJob)
  result.job = completedJob
  audit('job.completed', { jobId: job.id, kind: 'approve', proposalId: proposal.id, status: 'succeeded', target, oldHash, newHash: writtenHash, changeType: proposal.type })
  return result
}

/**
 * Approve and attempt to apply one pending/approved append-only proposal.
 * @returns {Promise<{proposal: object, job: object, backupPath: string, oldHash: string, newHash: string, encoding: string, eol: string, addedLeadingNewline: boolean}>}
 */
export async function runApprove({
  fs, project, config, proposalId, now = new Date(), actor = 'human_command', commandId = null,
  sessionId = null, confirmText = null, audit = () => {},
}) {
  const nowIso = now.toISOString()
  const jobId = jobIdFor('approve', now)
  const proposalLabel = validProposalId(proposalId) ? proposalId : String(proposalId ?? '').slice(0, 80)
  let locked = false
  let job = null
  let proposal = null
  let applied = false
  let appliedResult = null
  const auditBestEffort = (event, extra) => { try { audit(event, extra) } catch { /* post-apply audit must not revert a verified write */ } }
  try {
    acquireProjectLock({ fs, now, jobId, sessionId })
    locked = true
    job = {
      schemaVersion: 1, id: jobId, projectId: project.projectId, kind: 'approve',
      proposalId: proposalLabel, status: 'running', startedAt: nowIso, finishedAt: null,
      durationMs: null, actor, commandId, sessionId, result: null, error: null,
    }
    fs.writeStateJson(`jobs/${jobId}.json`, job)
    audit('job.started', { jobId, kind: 'approve', proposalId: proposalLabel, commandId })

    proposal = loadProposal(fs, proposalId)
    if (!['pending', 'approved'].includes(proposal.status)) {
      throw new AssistantError('PROPOSAL_NOT_APPROVABLE', `提案当前状态为 ${proposal.status}，只有 pending/approved 可批准应用。`)
    }
    const expiresMs = proposal.expiresAt ? Date.parse(proposal.expiresAt) : NaN
    if (Number.isFinite(expiresMs) && now.getTime() > expiresMs) {
      proposal.status = 'stale'
      proposal.staleReason = 'expired'
      proposal.staleAt = nowIso
      proposal.updatedAt = nowIso
      writeProposalFiles(fs, proposal)
      audit('proposal.stale', { jobId, proposalId, target: proposal.target?.path ?? null, reason: 'expired', expiresAt: proposal.expiresAt, commandId })
      throw new AssistantError('PROPOSAL_EXPIRED', '提案已过期，未修改目标文件；已标记 stale，请重新 close 生成新提案。')
    }

    const confirm = typeof confirmText === 'string' ? sanitizeText(confirmText, 300) : ''
    const needsConfirmation = proposal.risk === 'high' || (Array.isArray(proposal.questions) && proposal.questions.length > 0)
    if (needsConfirmation && confirm === '') {
      throw new AssistantError('PROPOSAL_NEEDS_CONFIRMATION', '该提案为高风险或包含未决冲突；请用 `approve <id> "确认文本"` 或 --confirm 明确确认后再应用。')
    }

    if (proposal.type === 'create_sop' || proposal.type === 'update_sop') {
      const sopResult = await applySopApprove({ fs, project, config, proposal, job, now, nowIso, actor, commandId, confirm, audit })
      job = sopResult.job
      applied = true
      appliedResult = sopResult
      return sopResult
    }

    if (!APPROVAL_TYPES.includes(proposal.type) || !APPROVAL_TARGETS.includes(proposal.target?.path)
      || proposal.change?.mode !== 'append' || typeof proposal.change?.content !== 'string' || proposal.change.content.trim() === '') {
      proposal.status = 'failed'
      proposal.failureCode = 'UNSUPPORTED_CHANGE'
      proposal.failedReason = '当前 S4 只支持 decisions.md/handoff.md 的 append-only 提案；未修改目标。'
      proposal.failedAt = nowIso
      proposal.updatedAt = nowIso
      writeProposalFiles(fs, proposal)
      audit('proposal.failed', { jobId, proposalId, target: proposal.target?.path ?? null, errorCode: 'UNSUPPORTED_CHANGE', commandId })
      throw new AssistantError('UNSUPPORTED_CHANGE', proposal.failedReason)
    }

    const target = proposal.target.path
    let oldBytes
    try {
      oldBytes = fs.readUserBytes(target, { maxBytes: MAX_TARGET_BYTES })
    } catch (error) {
      const missing = error instanceof AssistantError && error.code === 'NOT_FOUND'
      proposal.status = missing ? 'stale' : 'failed'
      proposal.staleReason = missing ? 'target_missing' : null
      proposal.failureCode = missing ? null : (error?.code ?? 'TARGET_READ_FAILED')
      proposal.failedReason = missing ? null : `无法读取目标：${error?.message ?? error}`
      proposal.staleAt = missing ? nowIso : undefined
      proposal.failedAt = missing ? undefined : nowIso
      proposal.updatedAt = nowIso
      writeProposalFiles(fs, proposal)
      audit(missing ? 'proposal.stale' : 'proposal.failed', { jobId, proposalId, target, reason: 'target_missing', errorCode: proposal.failureCode, commandId })
      throw new AssistantError(missing ? 'TARGET_MISSING' : 'TARGET_READ_FAILED', missing ? '提案目标文件不存在，已标 stale；未写入。' : `无法读取提案目标；已标 failed：${error?.message ?? error}`)
    }
    const oldHash = sha256(oldBytes)
    if (oldHash !== proposal.target.baseHash) {
      proposal.status = 'stale'
      proposal.staleReason = 'base_hash_mismatch'
      proposal.staleAt = nowIso
      proposal.expectedBaseHash = proposal.target.baseHash
      proposal.actualHashAtStale = oldHash
      proposal.updatedAt = nowIso
      writeProposalFiles(fs, proposal)
      audit('proposal.stale', { jobId, proposalId, target, reason: 'base_hash_mismatch', expectedHash: proposal.target.baseHash, actualHash: oldHash, commandId })
      throw new AssistantError('PROPOSAL_STALE', `目标 ${target} 已被外部改动（期望 baseHash 不符）；已标 stale，保留当前文件，未覆盖。请重新 /assistant close 生成新提案。`)
    }

    const built = buildAppendBytes(oldBytes, proposal.change.content)
    if (!built.ok) {
      proposal.status = 'failed'
      proposal.failureCode = built.code
      proposal.failedReason = built.message
      proposal.failedAt = nowIso
      proposal.updatedAt = nowIso
      writeProposalFiles(fs, proposal)
      audit('proposal.failed', { jobId, proposalId, target, errorCode: built.code, commandId })
      throw new AssistantError(built.code, built.message)
    }

    proposal.status = 'approved'
    proposal.decidedAt = nowIso
    proposal.decidedBy = actor
    proposal.decisionCommandId = commandId
    proposal.confirmation = confirm !== '' ? confirm : null
    proposal.updatedAt = nowIso
    writeProposalFiles(fs, proposal)
    audit('proposal.approved', {
      jobId, proposalId, target, baseHash: proposal.target.baseHash,
      confirmProvided: confirm !== '', risk: proposal.risk ?? null, commandId, actor,
    })

    let backup
    try {
      backup = createBackup(fs, target, oldBytes, now, oldHash)
    } catch (error) {
      proposal.status = 'failed'
      proposal.failureCode = error instanceof AssistantError ? error.code : 'BACKUP_FAILED'
      proposal.failedReason = error?.message ?? String(error)
      proposal.failedAt = nowIso
      proposal.updatedAt = nowIso
      writeProposalFiles(fs, proposal)
      audit('proposal.failed', { jobId, proposalId, target, errorCode: proposal.failureCode, commandId })
      throw error instanceof AssistantError ? error : new AssistantError('BACKUP_FAILED', proposal.failedReason)
    }
    proposal.backupPath = backup.path
    proposal.backupHash = backup.hash
    proposal.updatedAt = nowIso
    writeProposalFiles(fs, proposal)
    audit('backup.created', { jobId, proposalId, target, backupPath: backup.path, backupHash: backup.hash, targetHash: oldHash })

    try {
      fs.writeUserBytesAtomic(target, built.newBytes)
    } catch (error) {
      const restored = restoreOldTarget(fs, target, oldBytes)
      proposal.status = 'failed'
      proposal.failureCode = 'WRITE_FAILED'
      proposal.failedReason = `原子写入失败：${error?.message ?? error}`
      proposal.failedAt = nowIso
      proposal.restoreAttempted = true
      proposal.restored = restored
      proposal.updatedAt = nowIso
      writeProposalFiles(fs, proposal)
      if (restored) audit('backup.restored', { jobId, proposalId, target, backupPath: backup.path })
      audit('proposal.failed', { jobId, proposalId, target, errorCode: 'WRITE_FAILED', restored, commandId })
      throw new AssistantError('WRITE_FAILED', `原子写入失败，已${restored ? '确认原文件保持不变' : '尝试恢复但未能确认'}：${error?.message ?? error}`)
    }

    let newBytes
    try {
      newBytes = fs.readUserBytes(target, { maxBytes: MAX_TARGET_BYTES })
    } catch (error) {
      const restored = restoreOldTarget(fs, target, oldBytes)
      proposal.status = 'failed'
      proposal.failureCode = 'VERIFY_FAILED'
      proposal.failedReason = `写入后回读失败：${error?.message ?? error}`
      proposal.failedAt = nowIso
      proposal.restoreAttempted = true
      proposal.restored = restored
      proposal.updatedAt = nowIso
      writeProposalFiles(fs, proposal)
      if (restored) audit('backup.restored', { jobId, proposalId, target, backupPath: backup.path })
      audit('proposal.failed', { jobId, proposalId, target, errorCode: 'VERIFY_FAILED', restored, commandId })
      throw new AssistantError('VERIFY_FAILED', `写入后无法回读目标（恢复${restored ? '成功' : '失败'}）；未标记 applied。`)
    }
    const newHash = sha256(newBytes)
    const expectedHash = sha256(built.newBytes)
    if (newHash !== expectedHash) {
      const restored = restoreOldTarget(fs, target, oldBytes)
      proposal.status = 'failed'
      proposal.failureCode = 'VERIFY_FAILED'
      proposal.failedReason = `写入后回读哈希不一致（期望 ${expectedHash}，实际 ${newHash}）`
      proposal.failedAt = nowIso
      proposal.restoreAttempted = true
      proposal.restored = restored
      proposal.updatedAt = nowIso
      writeProposalFiles(fs, proposal)
      if (restored) audit('backup.restored', { jobId, proposalId, target, backupPath: backup.path })
      audit('proposal.failed', { jobId, proposalId, target, errorCode: 'VERIFY_FAILED', restored, commandId })
      throw new AssistantError('VERIFY_FAILED', `写入后回读哈希不一致；已${restored ? '恢复原文件' : '尝试恢复但未能确认'}，未标记 applied。`)
    }

    proposal.status = 'applied'
    proposal.appliedAt = nowIso
    proposal.appliedHash = newHash
    proposal.encoding = built.encoding
    proposal.eol = built.eol
    proposal.addedLeadingNewline = built.addedLeadingNewline
    proposal.appendedBytes = built.appendedBytes
    proposal.updatedAt = nowIso
    writeProposalFiles(fs, proposal)
    applied = true
    appliedResult = {
      proposal, job, backupPath: backup.path, oldHash, newHash,
      encoding: built.encodingLabel, eol: built.eol, addedLeadingNewline: built.addedLeadingNewline,
    }
    audit('proposal.applied', {
      jobId, proposalId, target, oldHash, newHash, backupPath: backup.path, backupHash: backup.hash,
      encoding: built.encoding, eol: built.eol, commandId, actor,
    })
    job = {
      ...job, status: 'succeeded', finishedAt: nowIso, durationMs: 0,
      result: { proposalId, target, oldHash, newHash, backupPath: backup.path, backupHash: backup.hash, encoding: built.encoding, eol: built.eol },
    }
    fs.writeStateJson(`jobs/${jobId}.json`, job)
    appliedResult.job = job
    audit('job.completed', { jobId, kind: 'approve', proposalId, status: 'succeeded', target, oldHash, newHash })
    return appliedResult
  } catch (error) {
    const failure = error instanceof AssistantError ? error : new AssistantError('APPROVAL_FAILED', `审批失败：${error?.message ?? error}`)
    if (applied && appliedResult !== null) {
      // Target was already verified and marked applied; do not downgrade it
      // because a later job/audit write failed. Surface a warning instead.
      appliedResult.warning = { code: failure.code, message: String(failure.message ?? failure).slice(0, 200) }
      return appliedResult
    }
    if (job !== null && locked) {
      const failedJob = {
        ...job, status: 'failed', finishedAt: nowIso, durationMs: 0,
        error: { code: failure.code, message: String(failure.message ?? failure).slice(0, 300) },
      }
      try { fs.writeStateJson(`jobs/${jobId}.json`, failedJob) } catch { /* keep original error */ }
      try { audit('job.failed', { jobId, kind: 'approve', proposalId: proposalLabel, errorCode: failure.code }) } catch { /* best effort */ }
    }
    throw failure
  } finally {
    if (locked) releaseProjectLock(fs, jobId)
  }
}

/**
 * Reject a pending proposal with a human reason. No target file is touched.
 */
export async function runReject({
  fs, project, config, proposalId, reason, now = new Date(), actor = 'human_command', commandId = null,
  sessionId = null, audit = () => {},
}) {
  const nowIso = now.toISOString()
  const jobId = jobIdFor('reject', now)
  const proposalLabel = validProposalId(proposalId) ? proposalId : String(proposalId ?? '').slice(0, 80)
  const sanitized = sanitizeText(reason, 500)
  if (sanitized.trim() === '') throw new AssistantError('REJECTION_REASON_REQUIRED', '拒绝必须给出原因。')
  let locked = false
  let job = null
  let rejected = false
  try {
    acquireProjectLock({ fs, now, jobId, sessionId })
    locked = true
    job = {
      schemaVersion: 1, id: jobId, projectId: project.projectId, kind: 'reject',
      proposalId: proposalLabel, status: 'running', startedAt: nowIso, finishedAt: null,
      durationMs: null, actor, commandId, sessionId, result: null, error: null,
    }
    fs.writeStateJson(`jobs/${jobId}.json`, job)
    audit('job.started', { jobId, kind: 'reject', proposalId: proposalLabel, commandId })
    const proposal = loadProposal(fs, proposalId)
    if (proposal.status !== 'pending') {
      throw new AssistantError('PROPOSAL_NOT_REJECTABLE', `提案当前状态为 ${proposal.status}，只有 pending 可拒绝。`)
    }
    proposal.status = 'rejected'
    proposal.rejectionReason = sanitized
    proposal.decidedAt = nowIso
    proposal.decidedBy = actor
    proposal.decisionCommandId = commandId
    proposal.updatedAt = nowIso
    writeProposalFiles(fs, proposal)
    rejected = true
    audit('proposal.rejected', {
      jobId, proposalId, target: proposal.target?.path ?? null, reason: sanitized,
      reasonChars: sanitized.length, commandId, actor,
    })
    job = {
      ...job, status: 'succeeded', finishedAt: nowIso, durationMs: 0,
      result: { proposalId, target: proposal.target?.path ?? null, rejectionReason: sanitized },
    }
    fs.writeStateJson(`jobs/${jobId}.json`, job)
    audit('job.completed', { jobId, kind: 'reject', proposalId, status: 'succeeded' })
    return { proposal, job }
  } catch (error) {
    const failure = error instanceof AssistantError ? error : new AssistantError('REJECT_FAILED', `拒绝失败：${error?.message ?? error}`)
    if (job !== null && locked && !rejected) {
      const failedJob = {
        ...job, status: 'failed', finishedAt: nowIso, durationMs: 0,
        error: { code: failure.code, message: String(failure.message ?? failure).slice(0, 300) },
      }
      try { fs.writeStateJson(`jobs/${jobId}.json`, failedJob) } catch { /* keep original error */ }
      try { audit('job.failed', { jobId, kind: 'reject', proposalId: proposalLabel, errorCode: failure.code }) } catch { /* best effort */ }
    }
    throw failure
  } finally {
    if (locked) releaseProjectLock(fs, jobId)
  }
}
