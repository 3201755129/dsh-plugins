/**
 * Pure helpers for the clinical-sas bundle: path policy, SAS work-dir choice,
 * log decoding/counting, bounded process capture, template staging.
 * No Harness imports here, so this file can be unit-tested with plain node.
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import os from 'node:os'

/** True when `target` resolves inside `base` (case-insensitive on Windows). */
export function isInside(base, target) {
  const b = resolve(base).toLowerCase()
  const t = resolve(target).toLowerCase()
  return t === b || t.startsWith(b + sep)
}

/** True when the string contains any non-ASCII character. */
export function hasNonAscii(value) {
  return /[^\x00-\x7f]/.test(String(value))
}

/** True when the path lives on the C: drive. */
export function isCDrive(value) {
  return /^[cC]:/.test(String(resolve(value)))
}

/**
 * Pick the SAS WORK / SASUSER directories.
 * Known machine fact: a non-ASCII WORK dir under C: fails kernel init (exit 112,
 * no log), while D:/E: project paths work. auto = project dirs, except C: + non-ASCII.
 */
export function pickWorkDirs(mode, sasFilePath, projectDir) {
  const sasDir = dirname(sasFilePath)
  const explicit = mode === 'project' || mode === 'temp' ? mode : 'auto'
  const projectWork = join(sasDir, 'saswork')
  const projectUser = join(sasDir, 'sasuser')
  let useTemp = false
  let reason = ''
  if (explicit === 'temp') {
    useTemp = true
    reason = 'workMode=temp'
  } else if (explicit === 'auto' && isCDrive(projectDir) && hasNonAscii(sasDir)) {
    useTemp = true
    reason = 'C: drive with non-ASCII project path'
  }
  if (!useTemp) return { work: projectWork, sasuser: projectUser, mode: 'project', reason: reason || 'project paths' }
  const root = join(os.tmpdir(), 'dsh_sas')
  return {
    work: join(root, 'work'),
    sasuser: join(root, 'sasuser'),
    mode: 'temp',
    reason,
  }
}

/** Decode a SAS log buffer: UTF-8 first, GBK when UTF-8 produces replacement chars. */
export function decodeLog(buffer) {
  const utf8 = buffer.toString('utf8')
  if (!utf8.includes('\uFFFD')) return { text: utf8, encoding: 'utf-8' }
  try {
    return { text: new TextDecoder('gbk').decode(buffer), encoding: 'gbk' }
  } catch {
    return { text: utf8, encoding: 'utf-8-lossy' }
  }
}

/** Count SAS ERROR / WARNING log lines and return the last `tailLines` lines. */
export function summarizeLog(text, tailLines = 30) {
  const lines = text.split(/\r?\n/)
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  let errorLines = 0
  let warningLines = 0
  for (const line of lines) {
    if (/^ERROR\b/.test(line)) errorLines += 1
    else if (/^WARNING\b/.test(line)) warningLines += 1
  }
  const start = Math.max(0, lines.length - Math.max(1, tailLines))
  return { errorLines, warningLines, tail: lines.slice(start).join('\n') }
}

/** Run one process, capture bounded stdout/stderr, honour timeout and abort. */
export function runProcess(command, args, { cwd, timeoutMs = 1800000, signal, maxCaptureBytes = 20000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const collect = (current, chunk) => {
      const next = current + chunk.toString('utf8')
      return next.length > maxCaptureBytes ? next.slice(-maxCaptureBytes) : next
    }
    child.stdout.on('data', (chunk) => { stdout = collect(stdout, chunk) })
    child.stderr.on('data', (chunk) => { stderr = collect(stderr, chunk) })
    const finish = (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolvePromise({ code, stdout, stderr, timedOut, durationMs: Date.now() - started })
    }
    const onAbort = () => { try { child.kill() } catch {} }
    const timer = setTimeout(() => { timedOut = true; try { child.kill() } catch {} }, Math.max(1000, timeoutMs))
    if (signal) {
      if (signal.aborted) { onAbort(); return finish(null) }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', (code) => finish(code))
  })
}

/** Create directories, remove stale files, never throw on a missing path. */
export function ensureDirs(dirs) {
  for (const dir of dirs) mkdirSync(dir, { recursive: true })
}

export function removeFiles(files) {
  for (const file of files) {
    try { rmSync(file, { force: true }) } catch {}
  }
}

/** Copy one resource tree into a destination, never overwriting existing files. */
export function stageTree(sourceDir, destDir) {
  const created = []
  const skipped = []
  const walk = (from, to) => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const src = join(from, entry.name)
      const dst = join(to, entry.name)
      if (entry.isDirectory()) {
        mkdirSync(dst, { recursive: true })
        walk(src, dst)
      } else if (statSync(src).isFile()) {
        if (existsSync(dst)) skipped.push(dst)
        else { copyFileSync(src, dst); created.push(dst) }
      }
    }
  }
  mkdirSync(destDir, { recursive: true })
  walk(sourceDir, destDir)
  return { created, skipped }
}

/** Read a file as text when it exists, else null. */
export function readTextIfExists(file) {
  try { return existsSync(file) ? readFileSync(file, 'utf8') : null } catch { return null }
}
