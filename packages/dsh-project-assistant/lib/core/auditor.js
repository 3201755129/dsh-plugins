/**
 * S5 deterministic drift audit (P0).
 *
 * Read-only over user files: the only writes go to the plugin state area
 * (reports/audit-*.md, jobs, audit log). No model is called and nothing in
 * the project is fixed, moved or rewritten. P1 semantic/LLM checks are not
 * part of this module and are declared as not run in the report.
 */
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { AssistantError } from './errors.js'
import { sha256 } from './project-fs.js'
import { HANDOFF_STALE_DAYS, OPTIONAL_CANONICAL_FILES, REQUIRED_CANONICAL_FILES } from './defaults.js'
import { loadProposals, loadQuestionsState } from './close-runner.js'
import { loadCanonicalSources } from './canonical-parser.js'
import { sanitizeForReport } from './close-protocol.js'

const OPEN_QUESTION_THRESHOLD = 3
const STALE_PROPOSAL_THRESHOLD = 3
const CONSECUTIVE_FAILED_JOBS = 2
const MAX_ISSUE_EVIDENCE = 40

function compactStamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-').replace('Z', '')
}

function listJsonNames(fs, dir) {
  try {
    return fs.readdir(dir).filter((entry) => entry.kind === 'file' && entry.name.endsWith('.json')).map((entry) => entry.name).sort()
  } catch { return [] }
}

function safeText(value, max = 240) {
  return sanitizeForReport(String(value ?? ''), max).text.replace(/\s+/g, ' ').trim()
}

function mdCell(value, max = 320) {
  return safeText(value, max).replace(/\|/g, '\\|')
}

function issue(level, check, evidence, suggestion, extra = {}) {
  return { level, check, evidence: safeText(evidence, 500), suggestion, ...extra }
}

function normalizeLevelOrder(level) {
  return level === 'high' ? 0 : level === 'warn' ? 1 : 2
}

function renderAuditReport({ project, config, generatedAt, jobId, issues, counts }) {
  const lines = []
  lines.push('# 项目审计报告（基础漂移审计）')
  lines.push('')
  lines.push(`- 项目：${project.name}（${project.projectId}）`)
  lines.push(`- 根目录：${project.root}`)
  lines.push(`- 生成时间：${generatedAt}`)
  lines.push(`- 模式：${config.mode}；模型调用：0 次（确定性检查，未调用 LLM）`)
  lines.push(`- 作业：${jobId}`)
  lines.push('- 范围：仅基础确定性漂移检查（P0）；P1 语义矛盾/规则↔流程覆盖检查未运行，需人工复核。')
  lines.push('- 只读声明：本报告只写插件状态区；未修改任何权威文件，不自动修复，不自动审批。')
  lines.push('')
  lines.push('## 概要')
  lines.push('')
  lines.push(`- 共 ${issues.length} 项：high ${counts.high ?? 0}、warn ${counts.warn ?? 0}、info ${counts.info ?? 0}`)
  lines.push('')
  lines.push('## 检查结果')
  lines.push('')
  lines.push('| 级别 | 检查 | 证据 | 建议 |')
  lines.push('|---|---|---|---|')
  if (issues.length === 0) {
    lines.push('| info | 无异常 | 未发现基础漂移项 | 继续按正常流程维护权威文件 |')
  } else {
    for (const item of issues) {
      lines.push(`| ${mdCell(item.level, 12)} | ${mdCell(item.check, 80)} | ${mdCell(item.evidence, 420)} | ${mdCell(item.suggestion, 240)} |`)
    }
  }
  lines.push('')
  lines.push('## 建议复核顺序')
  lines.push('')
  if (counts.high > 0) lines.push('1. 先处理 high：缺失/损坏的权威材料或无法安全读取的引用。')
  if (counts.warn > 0) lines.push(`${counts.high > 0 ? '2' : '1'}. 再处理 warn：过期交接、超时提案、坏引用、缓存过期或连续失败作业。`)
  lines.push('- 本报告只给证据和建议；所有权威文件的修正仍需负责人确认并走正常审批路径。')
  lines.push('')
  return `${lines.join('\n')}\n`
}

/**
 * Run deterministic checks and persist an audit report. Never writes a user
 * file and never calls a model.
 */
export function runAudit({ fs, project, config, now = new Date(), actor = 'human_command', audit = () => {} }) {
  const nowIso = now.toISOString()
  const jobId = `job-audit-${compactStamp(now)}-${randomUUID().slice(0, 6)}`
  const auditBestEffort = (event, extra) => { try { audit(event, extra) } catch { /* post-report audit best effort */ } }
  const job = {
    schemaVersion: 1, id: jobId, projectId: project.projectId, kind: 'audit',
    status: 'running', startedAt: nowIso, finishedAt: null, durationMs: null, actor,
    result: null, error: null,
  }
  fs.writeStateJson(`jobs/${jobId}.json`, job)
  auditBestEffort('job.started', { jobId, kind: 'audit', actor })
  try {
    const issues = []
    let index = null
    try { index = fs.readStateJson('state/file-index.json', null) } catch { index = null }
    if (index === null) {
      issues.push(issue('warn', 'index.missing', 'state/file-index.json 不存在或不可读', '运行 /assistant map 重建文件地图；审计不会代写。'))
    } else {
      for (const item of index.health?.required ?? []) {
        if (item.status === 'missing') issues.push(issue('high', 'docs.required.missing', `必需权威文件缺失：${item.path}`, '创建/恢复该权威文件并运行 /assistant map；审计不会创建文件。'))
        else if (item.status === 'empty') issues.push(issue('warn', 'docs.required.empty', `必需权威文件为空：${item.path}`, '补齐权威内容后重新 map/refresh。'))
        else if (item.status === 'placeholder') issues.push(issue('warn', 'docs.required.placeholder', `必需权威文件疑似占位：${item.path}`, '核对是否仍是模板占位，补齐后重新 map。'))
      }
      for (const item of index.health?.optional ?? []) {
        if (item.status === 'empty') issues.push(issue('warn', 'docs.optional.empty', `可选权威文件为空：${item.actualPath ?? item.path}`, '补齐或移除空占位；审计不修改。'))
        else if (item.status === 'placeholder') issues.push(issue('warn', 'docs.optional.placeholder', `可选权威文件疑似占位：${item.actualPath ?? item.path}`, '核对并补齐占位。'))
      }
      for (const item of index.health?.stale ?? []) {
        issues.push(issue('warn', 'handoff.stale', `${item.path} 超过 ${HANDOFF_STALE_DAYS} 天未更新（${item.ageDays ?? '?'} 天；mtime ${item.mtime ?? '?'}）`, '请负责人更新 handoff.md 当前状态；审计不自动改写。'))
      }
      for (const ref of (index.health?.referenceIssues ?? index.references?.filter((item) => ['missing', 'outside_root', 'unsafe', 'link'].includes(item.status)) ?? []).slice(0, MAX_ISSUE_EVIDENCE)) {
        issues.push(issue('warn', 'references.broken', `${ref.from}:${ref.line ?? '?'} 引用的本地路径 ${ref.raw ?? ref.target ?? '?'} 状态=${ref.status}`, '核对文档引用或恢复被引用文件；不要直接改权威文件。'))
      }
      const generatedMs = Date.parse(index.generatedAt)
      if (Number.isFinite(generatedMs)) {
        for (const path of [...REQUIRED_CANONICAL_FILES, ...OPTIONAL_CANONICAL_FILES]) {
          try {
            const { abs } = fs.resolveUserPath(path)
            const stat = statSync(abs)
            if (stat.mtimeMs > generatedMs + 1000) {
              issues.push(issue('warn', 'index.stale', `${path} 的 mtime ${new Date(stat.mtimeMs).toISOString()} 晚于文件地图生成时间 ${index.generatedAt}`, '运行 /assistant map 刷新文件地图。'))
            }
          } catch { /* missing/denied is reported by health checks */ }
        }
      }
    }

    let proposals = []
    try { proposals = loadProposals(fs, config.stateDir) } catch { proposals = [] }
    const expiredPending = proposals.filter((item) => item.status === 'pending' && item.expiresAt && Date.parse(item.expiresAt) < now.getTime())
    for (const item of expiredPending.slice(0, MAX_ISSUE_EVIDENCE)) {
      issues.push(issue('warn', 'proposal.expired', `pending 提案 ${item.id} 已过期（expiresAt ${item.expiresAt}；目标 ${item.target?.path ?? '?'}）`, '审阅并拒绝/重新生成；过期提案批准会失败并标 stale。'))
    }
    const staleProposals = proposals.filter((item) => item.status === 'stale')
    if (staleProposals.length >= STALE_PROPOSAL_THRESHOLD) {
      issues.push(issue('warn', 'proposal.stale_accumulation', `${staleProposals.length} 个 stale 提案（阈值 ${STALE_PROPOSAL_THRESHOLD}）`, '清理/审阅 stale 原因，重新 close 生成新提案。'))
    }

    let openQuestions = []
    try { openQuestions = loadQuestionsState(fs).questions.filter((item) => item.status === 'open') } catch { openQuestions = [] }
    if (openQuestions.length > OPEN_QUESTION_THRESHOLD) {
      issues.push(issue('warn', 'question.open_threshold', `${openQuestions.length} 个 open 问题超过阈值 ${OPEN_QUESTION_THRESHOLD}（${openQuestions.slice(0, 5).map((item) => item.id).join('、')}）`, '用 /assistant resolve <id> "<回答>" 处理，或人工核对 state/questions.json。'))
    } else if (openQuestions.length > 0) {
      issues.push(issue('info', 'question.open', `${openQuestions.length} 个 open 问题（${openQuestions.map((item) => item.id).join('、')}）`, '可运行 /assistant questions 查看并用 resolve 处理。'))
    }

    let canonical = null
    try { canonical = loadCanonicalSources({ fs, config, now }) } catch { canonical = null }
    let brief = null
    try { brief = fs.readStateJson('state/brief.json', null) } catch { brief = null }
    if (brief === null) {
      issues.push(issue('info', 'brief.missing', 'state/brief.json 不存在或不可读', '运行 /assistant brief 生成简报。'))
    } else {
      for (const source of Array.isArray(brief.sources) ? brief.sources : []) {
        if (typeof source?.path !== 'string' || typeof source?.sha256 !== 'string') continue
        try {
          const bytes = fs.readUserBytes(source.path, { maxBytes: 16 * 1024 * 1024 })
          const current = sha256(bytes)
          if (current !== source.sha256) {
            issues.push(issue('warn', 'brief.stale', `简报来源 ${source.path} 的当前哈希 ${current.slice(0, 19)}… 与生成时 ${source.sha256.slice(0, 19)}… 不一致`, '运行 /assistant brief refresh 重建简报。'))
          }
        } catch {
          issues.push(issue('warn', 'brief.source_missing', `简报来源 ${source.path} 当前不可读`, '核对权威文件后运行 /assistant brief refresh。'))
        }
      }
      const briefSopPaths = new Set((Array.isArray(brief.sources) ? brief.sources : []).filter((item) => item?.kind === 'sop').map((item) => item.path))
      for (const sop of canonical?.activeSops ?? []) {
        if (!briefSopPaths.has(sop.path)) {
          issues.push(issue('warn', 'brief.sop_missing', `生效 SOP ${sop.path} 未出现在简报来源中`, '运行 /assistant brief refresh 让生效 SOP 进入简报索引。'))
        }
      }
    }

    const jobs = []
    for (const name of listJsonNames(fs, `${config.stateDir}/jobs`)) {
      try {
        const item = fs.readStateJson(`jobs/${name}`, null)
        if (item && typeof item === 'object' && typeof item.id === 'string' && item.id !== jobId) jobs.push(item)
      } catch { /* one corrupt job record must not hide the rest */ }
    }
    jobs.sort((a, b) => String(b.finishedAt ?? b.startedAt ?? '').localeCompare(String(a.finishedAt ?? a.startedAt ?? '')))
    let consecutiveFailed = 0
    for (const item of jobs) {
      if (item.status === 'failed') consecutiveFailed += 1
      else break
    }
    if (consecutiveFailed >= CONSECUTIVE_FAILED_JOBS) {
      const ids = jobs.slice(0, consecutiveFailed).map((item) => `${item.id}${item.error?.code ? `（${item.error.code}）` : ''}`)
      issues.push(issue('warn', 'jobs.consecutive_failures', `最近 ${consecutiveFailed} 个作业连续失败：${ids.slice(0, 5).join('、')}`, '查看 jobs/ 与 audit/events.jsonl 的失败原因，再决定是否重试。'))
    }

    const autoEffective = config.mode === 'standard' && config.consolidation?.auto === true
    issues.push(issue('info', 'config.mode', `mode=${config.mode}；consolidation.auto=${config.consolidation?.auto ?? false}（实际自动整理：${autoEffective ? '已开启' : '未启用'}）；audit.auto=${config.audit?.auto ?? false}；本次未调用模型`, '信息展示：strict 从不自动外发会话内容；standard 且 consolidation.auto=true 时由 Host 调度器按空闲阈值自动整理（仅写派生物/待审提案）；audit 自动仍不启用。'))
    issues.sort((a, b) => normalizeLevelOrder(a.level) - normalizeLevelOrder(b.level))
    const counts = { high: 0, warn: 0, info: 0 }
    for (const item of issues) counts[item.level] = (counts[item.level] ?? 0) + 1
    const generatedAt = nowIso
    const reportPath = `reports/audit-${compactStamp(now)}.md`
    fs.writeStateText(reportPath, renderAuditReport({ project, config, generatedAt, jobId, issues, counts }))
    const completedJob = {
      ...job, status: 'succeeded', finishedAt: nowIso, durationMs: 0,
      result: { reportPath, issues: issues.length, counts },
    }
    fs.writeStateJson(`jobs/${jobId}.json`, completedJob)
    auditBestEffort('audit.completed', { jobId, reportPath, issues: issues.length, counts })
    auditBestEffort('job.completed', { jobId, kind: 'audit', status: 'succeeded', issues: issues.length, counts })
    return { job: completedJob, reportPath, issues, counts, generatedAt }
  } catch (error) {
    const failure = error instanceof AssistantError ? error : new AssistantError('AUDIT_FAILED', `审计失败：${error?.message ?? error}`)
    try {
      fs.writeStateJson(`jobs/${jobId}.json`, { ...job, status: 'failed', finishedAt: nowIso, durationMs: 0, error: { code: failure.code, message: String(failure.message ?? failure).slice(0, 300) } })
    } catch { /* keep original error */ }
    auditBestEffort('job.failed', { jobId, kind: 'audit', errorCode: failure.code })
    throw failure
  }
}
