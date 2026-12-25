import { isAbsolute } from 'node:path'
import { AssistantError } from './errors.js'

export const SCHEMA_VERSION = 1
export const DEFAULT_STATE_DIR = '.dsh-assistant'
export const MODES = Object.freeze(['strict', 'standard'])
export const REQUIRED_CANONICAL_FILES = Object.freeze([
  'AGENTS.md',
  'decisions.md',
  'handoff.md',
  'todo.md',
])
export const OPTIONAL_CANONICAL_FILES = Object.freeze(['docs/PROJECT-NOTES.md'])
export const HANDOFF_STALE_DAYS = 14

export const DEFAULT_EXCLUDES = Object.freeze([
  '.git',
  '.git/**',
  'node_modules',
  'node_modules/**',
  '.dsh-assistant/**',
  'out/**',
  'tmp/**',
])

export const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  mode: 'strict',
  stateDir: DEFAULT_STATE_DIR,
  ownerLabel: '',
  exclude: [...DEFAULT_EXCLUDES],
  scan: {
    maxFiles: 5000,
    maxIndexFileBytes: 262144,
    maxContentBytesPerRun: 67108864,
    followSymlinks: false,
  },
  brief: { maxTokens: 1000, maxTodoItems: 5, maxRecentDecisions: 5 },
  consolidation: {
    auto: false,
    minIntervalMinutes: 10,
    // Auto-close guard rails (per project; only standard + auto=true runs).
    autoFailureBackoffMinutes: 10,
    autoMaxBackoffMinutes: 240,
    autoMaxRunsPerHour: 6,
    autoMaxTokensPerDay: 200000,
    maxInputTokens: 16000,
    // 2048 truncated real deepseek-flash close output (finish=max-tokens); 8192
    // lets the strict JSON finish while remaining a bounded ceiling.
    maxOutputTokens: 8192,
    maxCallsPerJob: 4,
    temperature: 0.1,
    model: null,
  },
  proposals: { expireDays: 14, maxPerClose: 8 },
  sop: { dir: 'docs/SOP' },
  audit: { auto: false },
})

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Normalize and validate the directory used for assistant-owned state. */
export function normalizeStateDir(value = DEFAULT_STATE_DIR) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AssistantError('CONFIG_INVALID', 'stateDir 必须是非空相对路径。')
  }
  let normalized = value.trim().replaceAll('\\', '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  normalized = normalized.replace(/\/+$/, '')
  if (normalized === '' || normalized === '.' || normalized === '..') {
    throw new AssistantError('CONFIG_INVALID', 'stateDir 不能是项目根、空路径或 ..。')
  }
  if (isAbsolute(value) || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('/')) {
    throw new AssistantError('CONFIG_INVALID', 'stateDir 必须是项目根内的相对路径。')
  }
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment.includes('\0')) {
      throw new AssistantError('CONFIG_INVALID', `stateDir 含有非法路径段：${JSON.stringify(segment)}`)
    }
    if (segment === '.git' || segment === 'node_modules') {
      throw new AssistantError('CONFIG_INVALID', 'stateDir 不能位于 .git 或 node_modules 中。')
    }
  }
  return segments.join('/')
}

function normalizeRelativeDir(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AssistantError('CONFIG_INVALID', `${label} 必须是非空相对路径。`)
  }
  let normalized = value.trim().replaceAll('\\', '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  normalized = normalized.replace(/\/+$/, '')
  if (normalized === '' || isAbsolute(value) || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('/')) {
    throw new AssistantError('CONFIG_INVALID', `${label} 必须是项目根内的相对目录。`)
  }
  const segments = normalized.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('\0'))) {
    throw new AssistantError('CONFIG_INVALID', `${label} 含有非法路径段。`)
  }
  return segments.join('/')
}

function numberField(value, fallback, label, { integer = true, min = 0, exclusiveMin = false, max = Number.MAX_SAFE_INTEGER } = {}) {
  const resolved = value === undefined ? fallback : value
  if (typeof resolved !== 'number' || !Number.isFinite(resolved)) {
    throw new AssistantError('CONFIG_INVALID', `${label} 必须是有限数字。`)
  }
  if (integer && !Number.isInteger(resolved)) {
    throw new AssistantError('CONFIG_INVALID', `${label} 必须是整数。`)
  }
  if (exclusiveMin ? resolved <= min : resolved < min) {
    throw new AssistantError('CONFIG_INVALID', `${label} 必须${exclusiveMin ? '大于' : '不小于'} ${min}。`)
  }
  if (resolved > max) {
    throw new AssistantError('CONFIG_INVALID', `${label} 不能大于 ${max}。`)
  }
  return resolved
}

function booleanField(value, fallback, label) {
  const resolved = value === undefined ? fallback : value
  if (typeof resolved !== 'boolean') {
    throw new AssistantError('CONFIG_INVALID', `${label} 必须是 true 或 false。`)
  }
  return resolved
}

function stringField(value, fallback, label) {
  const resolved = value === undefined ? fallback : value
  if (typeof resolved !== 'string') throw new AssistantError('CONFIG_INVALID', `${label} 必须是字符串。`)
  return resolved
}

/**
 * Merge default config + plugin defaults + project overrides and validate.
 * Arrays of excludes are unioned (defaults cannot be silently dropped); the
 * state dir, `.git` and `node_modules` are always excluded.
 *
 * @param {Record<string, unknown>} [raw] project-level overrides
 * @param {{ pluginDefaults?: Record<string, unknown> }} [options]
 */
export function normalizeConfig(raw = {}, { pluginDefaults = {} } = {}) {
  if (!isPlainObject(raw)) throw new AssistantError('CONFIG_INVALID', '项目配置必须是 JSON 对象。')
  if (!isPlainObject(pluginDefaults)) throw new AssistantError('CONFIG_INVALID', '插件默认配置必须是对象。')
  for (const [label, value] of [['项目配置', raw], ['插件默认配置', pluginDefaults]]) {
    if (value.schemaVersion !== undefined && value.schemaVersion !== SCHEMA_VERSION) {
      throw new AssistantError('CONFIG_SCHEMA_UNSUPPORTED', `${label} schemaVersion=${String(value.schemaVersion)} 不受支持（当前 ${SCHEMA_VERSION}）。`)
    }
  }

  const mode = raw.mode ?? pluginDefaults.mode ?? 'strict'
  if (!MODES.includes(mode)) {
    throw new AssistantError('CONFIG_INVALID', `mode 必须是 ${MODES.join(' 或 ')}，收到 ${JSON.stringify(mode)}。`)
  }
  const stateDir = normalizeStateDir(raw.stateDir ?? pluginDefaults.stateDir ?? DEFAULT_STATE_DIR)
  const ownerLabel = stringField(raw.ownerLabel ?? pluginDefaults.ownerLabel, '', 'ownerLabel').trim()
  if (ownerLabel.length > 120) throw new AssistantError('CONFIG_INVALID', 'ownerLabel 不能超过 120 个字符。')

  const rawExcludes = [pluginDefaults.exclude, raw.exclude].filter((x) => x !== undefined)
  for (const list of rawExcludes) {
    if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || item.trim() === '')) {
      throw new AssistantError('CONFIG_INVALID', 'exclude 必须是非空字符串数组。')
    }
  }
  const exclude = [...new Set([
    ...DEFAULT_EXCLUDES,
    stateDir,
    `${stateDir}/**`,
    '.git',
    '.git/**',
    'node_modules',
    'node_modules/**',
    ...rawExcludes.flat(),
  ].map((item) => normalizePatternSafe(item)).filter(Boolean))]

  const scanInput = { ...DEFAULT_CONFIG.scan, ...(pluginDefaults.scan ?? {}), ...(raw.scan ?? {}) }
  if (pluginDefaults.scan !== undefined && !isPlainObject(pluginDefaults.scan)) {
    throw new AssistantError('CONFIG_INVALID', '插件默认配置 scan 必须是对象。')
  }
  if (raw.scan !== undefined && !isPlainObject(raw.scan)) {
    throw new AssistantError('CONFIG_INVALID', 'scan 必须是对象。')
  }
  if (scanInput.followSymlinks !== false) {
    throw new AssistantError('CONFIG_UNSUPPORTED', 'S1 仅支持 followSymlinks=false；不跟随符号链接/联接点，避免越界。')
  }
  const scan = {
    maxFiles: numberField(scanInput.maxFiles, DEFAULT_CONFIG.scan.maxFiles, 'scan.maxFiles', { min: 1, max: 1_000_000 }),
    maxIndexFileBytes: numberField(scanInput.maxIndexFileBytes, DEFAULT_CONFIG.scan.maxIndexFileBytes, 'scan.maxIndexFileBytes', { min: 0 }),
    maxContentBytesPerRun: numberField(scanInput.maxContentBytesPerRun, DEFAULT_CONFIG.scan.maxContentBytesPerRun, 'scan.maxContentBytesPerRun', { min: 0 }),
    followSymlinks: false,
  }
  if (scan.maxIndexFileBytes > 64 * 1024 * 1024) {
    throw new AssistantError('CONFIG_INVALID', 'scan.maxIndexFileBytes 不能超过 64 MiB；S1 不应把大文件读入地图。')
  }

  const briefInput = { ...DEFAULT_CONFIG.brief, ...(pluginDefaults.brief ?? {}), ...(raw.brief ?? {}) }
  const brief = {
    // At least 64 tokens keeps the compact fallback notice representable; the
    // default is 1000. The composer still guards every result against the cap.
    maxTokens: numberField(briefInput.maxTokens, DEFAULT_CONFIG.brief.maxTokens, 'brief.maxTokens', { min: 64 }),
    maxTodoItems: numberField(briefInput.maxTodoItems, DEFAULT_CONFIG.brief.maxTodoItems, 'brief.maxTodoItems', { min: 0 }),
    maxRecentDecisions: numberField(briefInput.maxRecentDecisions, DEFAULT_CONFIG.brief.maxRecentDecisions, 'brief.maxRecentDecisions', { min: 0 }),
  }

  const consolidationInput = {
    ...DEFAULT_CONFIG.consolidation,
    ...(pluginDefaults.consolidation ?? {}),
    ...(raw.consolidation ?? {}),
  }
  const autoExplicit = raw.consolidation?.auto ?? pluginDefaults.consolidation?.auto
  const consolidation = {
    auto: booleanField(autoExplicit, mode === 'standard', 'consolidation.auto'),
    minIntervalMinutes: numberField(consolidationInput.minIntervalMinutes, DEFAULT_CONFIG.consolidation.minIntervalMinutes, 'consolidation.minIntervalMinutes', { min: 0, exclusiveMin: true }),
    autoFailureBackoffMinutes: numberField(consolidationInput.autoFailureBackoffMinutes, DEFAULT_CONFIG.consolidation.autoFailureBackoffMinutes, 'consolidation.autoFailureBackoffMinutes', { min: 0, exclusiveMin: true, max: 10080 }),
    autoMaxBackoffMinutes: numberField(consolidationInput.autoMaxBackoffMinutes, DEFAULT_CONFIG.consolidation.autoMaxBackoffMinutes, 'consolidation.autoMaxBackoffMinutes', { min: 0, exclusiveMin: true, max: 43200 }),
    autoMaxRunsPerHour: numberField(consolidationInput.autoMaxRunsPerHour, DEFAULT_CONFIG.consolidation.autoMaxRunsPerHour, 'consolidation.autoMaxRunsPerHour', { min: 0, max: 1000 }),
    autoMaxTokensPerDay: numberField(consolidationInput.autoMaxTokensPerDay, DEFAULT_CONFIG.consolidation.autoMaxTokensPerDay, 'consolidation.autoMaxTokensPerDay', { min: 0 }),
    maxInputTokens: numberField(consolidationInput.maxInputTokens, DEFAULT_CONFIG.consolidation.maxInputTokens, 'consolidation.maxInputTokens', { min: 1 }),
    maxOutputTokens: numberField(consolidationInput.maxOutputTokens, DEFAULT_CONFIG.consolidation.maxOutputTokens, 'consolidation.maxOutputTokens', { min: 1 }),
    maxCallsPerJob: numberField(consolidationInput.maxCallsPerJob, DEFAULT_CONFIG.consolidation.maxCallsPerJob, 'consolidation.maxCallsPerJob', { min: 1 }),
    temperature: numberField(consolidationInput.temperature, DEFAULT_CONFIG.consolidation.temperature, 'consolidation.temperature', { integer: false, min: 0, max: 2 }),
    model: consolidationInput.model === null || consolidationInput.model === undefined
      ? null
      : stringField(consolidationInput.model, null, 'consolidation.model'),
  }
  if (consolidation.model !== null && consolidation.model.trim() === '') {
    throw new AssistantError('CONFIG_INVALID', 'consolidation.model 必须是非空字符串或 null。')
  }

  const proposalsInput = { ...DEFAULT_CONFIG.proposals, ...(pluginDefaults.proposals ?? {}), ...(raw.proposals ?? {}) }
  const proposals = {
    expireDays: numberField(proposalsInput.expireDays, DEFAULT_CONFIG.proposals.expireDays, 'proposals.expireDays', { integer: false, min: 0, exclusiveMin: true }),
    maxPerClose: numberField(proposalsInput.maxPerClose, DEFAULT_CONFIG.proposals.maxPerClose, 'proposals.maxPerClose', { min: 1 }),
  }
  const sopInput = { ...DEFAULT_CONFIG.sop, ...(pluginDefaults.sop ?? {}), ...(raw.sop ?? {}) }
  const sop = { dir: normalizeRelativeDir(sopInput.dir, 'sop.dir') }
  if (sop.dir === stateDir || sop.dir.startsWith(`${stateDir}/`)) {
    throw new AssistantError('CONFIG_INVALID', 'sop.dir 不能位于插件状态区 stateDir 内。')
  }
  const auditInput = { ...DEFAULT_CONFIG.audit, ...(pluginDefaults.audit ?? {}), ...(raw.audit ?? {}) }
  const audit = { auto: booleanField(auditInput.auto, false, 'audit.auto') }

  return {
    schemaVersion: SCHEMA_VERSION,
    mode,
    stateDir,
    ownerLabel,
    exclude,
    scan,
    brief,
    consolidation,
    proposals,
    sop,
    audit,
  }
}

function normalizePatternSafe(value) {
  let pattern = String(value).trim().replaceAll('\\', '/')
  while (pattern.startsWith('./')) pattern = pattern.slice(2)
  return pattern.replace(/^\/+/, '').replace(/\/+$/, '')
}

/** Deep clone the built-in defaults (useful for tests and docs). */
export function cloneDefaultConfig() {
  return structuredClone(DEFAULT_CONFIG)
}
