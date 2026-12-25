/**
 * clinical-sas bundle: three model-facing tools for clinical SAS programming.
 *
 *   sas_run      run one SAS 9.4 batch job, report real exit code + log counts
 *   pv_compare   three-layer P/V (or new/old) dataset comparison
 *   project_init scaffold a DSH-ready SAS project directory
 *
 * Skill text ships in ./skills (mounted by the same bundle patch).
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { defineTool } from './lib/tool-kit.js'
import {
  decodeLog, ensureDirs, isInside, pickWorkDirs,
  removeFiles, runProcess, stageTree, summarizeLog,
} from './lib/core.js'

export const name = 'clinical-sas'
export const inject = ['tools']

const DEFAULT_SAS = 'C:\\Program Files\\SASHome\\SASFoundation\\9.4\\sas.exe'
const RESOURCES = fileURLToPath(new URL('./resources', import.meta.url))

// No schemastery Config is declared here: change these defaults, or set the
// environment variables when launching dsh.
const DEFAULTS = {
  sasExe: process.env.CLINICAL_SAS_EXE || DEFAULT_SAS,
  pythonExe: process.env.CLINICAL_SAS_PYTHON || '',
  workMode: process.env.CLINICAL_SAS_WORKMODE || 'auto',
  allowOutsideWorkspace: process.env.CLINICAL_SAS_ALLOW_OUTSIDE === '1',
  timeoutSec: Number(process.env.CLINICAL_SAS_TIMEOUT || 1800),
  maxLogTailLines: Number(process.env.CLINICAL_SAS_LOG_TAIL || 30),
}

/** Session working directory, falling back to the Host process directory. */
async function sessionDir(ctx, exec) {
  const wd = ctx.get('workingDirectory')
  if (wd !== undefined && exec.agent !== undefined) {
    try { return await wd.ensure(exec.agent) } catch { /* fall through */ }
  }
  return process.cwd()
}

function resolveInput(raw, base, allowOutside, label) {
  const target = isAbsolute(raw) ? raw : join(base, raw)
  const resolved = resolve(target)
  if (!allowOutside && !isInside(base, resolved)) {
    throw new Error(label + ' must stay inside the session working directory (' + base + '): ' + resolved)
  }
  return resolved
}

function timestamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

function pythonPath(cfg) {
  if (cfg.pythonExe) return cfg.pythonExe
  const home = process.env.USERPROFILE || process.env.HOME || ''
  const bundled = join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe')
  return existsSync(bundled) ? bundled : 'python'
}

const text = (value) => [{ type: 'text', text: value }]

/** Register the three tools; each registration is owned by the plugin context. */
export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const register = (definition) => {
    ctx.effect(() => {
      const dispose = ctx.tools.register(definition)
      return () => dispose()
    })
  }

  register(defineTool({
    name: 'sas_run',
    description:
      'Run one SAS 9.4 program in batch mode inside the session working directory and report the real '
      + 'SAS exit code, ERROR/WARNING log line counts, a log tail, and the .log/.lst paths. '
      + 'Use this instead of assembling cmd.exe / %ERRORLEVEL% one-liners. Exit 0 = success, '
      + '1 = warnings only, 2 = program errors, 111/112 = kernel init failure (usually no log at all), '
      + '104 = the log is locked by another sas.exe. The tool never throws on a SAS ERROR; it returns the facts.',
    parameters: {
      sysin: { type: 'string', required: true, description: 'The .sas program, relative to the session directory or absolute inside it.' },
      config: { type: 'string', description: 'Optional SAS config file for -CONFIG, for example the u8 sasv9.cfg.' },
      log: { type: 'string', description: 'Optional -log path; defaults to the .sas path with .log.' },
      print: { type: 'string', description: 'Optional -print (.lst) path; defaults to the .sas path with .lst.' },
      workMode: {
        type: 'string',
        enum: ['auto', 'project', 'temp'],
        description: 'auto: project saswork/sasuser, except a C: drive path with non-ASCII characters, where an '
          + 'ASCII temp WORK is used to avoid exit 112 with no log. project: always beside the .sas file. temp: always ASCII temp.',
      },
      timeoutSec: { type: 'integer', description: 'Wall-clock limit in seconds; the process is killed when exceeded.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['exitCode', 'hasLog', 'errorLines', 'warningLines', 'durationMs', 'logPath', 'printPath', 'workDir', 'workSource', 'logTail'],
        properties: {
          exitCode: { type: 'integer', description: 'Process exit code; -1 when killed by a signal.' },
          hasLog: { type: 'boolean' },
          errorLines: { type: 'integer' },
          warningLines: { type: 'integer' },
          durationMs: { type: 'integer' },
          logEncoding: { type: 'string' },
          logPath: { type: 'string' },
          printPath: { type: 'string' },
          workDir: { type: 'string' },
          workSource: { type: 'string', description: 'project | temp plus the reason.' },
          logTail: { type: 'string' },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => text(
        'SAS_EXIT=' + value.exitCode
        + '  LOG=' + (value.hasLog ? 'yes' : 'NO')
        + '  ERROR=' + value.errorLines
        + '  WARNING=' + value.warningLines
        + '  ' + value.durationMs + 'ms'
        + '  work=' + value.workSource
        + (value.note ? '\n' + value.note : ''),
      ),
    },
    async execute(args, exec) {
      const base = await sessionDir(ctx, exec)
      const allowOutside = cfg.allowOutsideWorkspace === true
      const sysin = resolveInput(args.sysin, base, allowOutside, 'sysin')
      if (!existsSync(sysin)) throw new Error('sas program not found: ' + sysin)
      if (!existsSync(cfg.sasExe)) throw new Error('sas.exe not found: ' + cfg.sasExe)
      const logPath = args.log ? resolveInput(args.log, base, allowOutside, 'log') : sysin.replace(/\.sas$/i, '') + '.log'
      const printPath = args.print ? resolveInput(args.print, base, allowOutside, 'print') : sysin.replace(/\.sas$/i, '') + '.lst'
      const picked = pickWorkDirs(args.workMode || cfg.workMode, sysin, base)
      ensureDirs([dirname(logPath), dirname(printPath), picked.work, picked.sasuser])
      removeFiles([logPath, printPath])

      const argv = ['-batch', '-nosplash', '-noterminal', '-sysin', sysin, '-log', logPath, '-print', printPath, '-work', picked.work, '-sasuser', picked.sasuser]
      if (args.config) {
        const configFile = resolveInput(args.config, base, allowOutside, 'config')
        if (!existsSync(configFile)) throw new Error('SAS config file not found: ' + configFile)
        argv.unshift('-CONFIG', configFile)
      }
      const timeoutMs = Math.max(10, Number(args.timeoutSec || cfg.timeoutSec || 1800)) * 1000
      const started = Date.now()
      const run = await runProcess(cfg.sasExe, argv, { cwd: dirname(sysin), timeoutMs, signal: exec.signal })
      const durationMs = Date.now() - started
      const hasLog = existsSync(logPath)
      let summary = { errorLines: 0, warningLines: 0, tail: '' }
      let logEncoding = 'none'
      if (hasLog) {
        const decoded = decodeLog(readFileSync(logPath))
        logEncoding = decoded.encoding
        summary = summarizeLog(decoded.text, Number(cfg.maxLogTailLines) || 30)
      }
      let note = ''
      if (!hasLog) note = 'no .log written: treat as kernel init failure (111/112). Check -sasuser/-work and the path; if this is a C: drive path with non-ASCII characters, retry with workMode=temp.'
      else if (run.timedOut) note = 'the job hit timeoutSec and was killed; the log is partial.'
      else if (run.code === 104) note = 'exit 104: the log/lst is locked by another sas.exe or editor.'
      else if (run.code === 2) note = 'exit 2: the program has ERROR lines; read the log tail before changing code.'
      else if (run.code === 1) note = 'exit 1: warnings only; judge each WARNING line.'
      const stderrTail = run.stderr ? run.stderr.slice(-2000) : ''
      if (stderrTail && !hasLog) note += '\nstderr: ' + stderrTail
      return {
        exitCode: run.code === null ? -1 : run.code,
        hasLog,
        errorLines: summary.errorLines,
        warningLines: summary.warningLines,
        durationMs,
        logEncoding,
        logPath,
        printPath,
        workDir: picked.work,
        workSource: picked.mode + ' (' + picked.reason + ')',
        logTail: summary.tail,
        note,
      }
    },
    presentCall: (args) => ({ card: 'terminal', title: 'SAS batch run', description: 'sas_run ' + args.sysin }),
  }))

  register(defineTool({
    name: 'pv_compare',
    description:
      'Compare a production (P) and validation (V) dataset, or two versions of one dataset, in the fixed three-layer '
      + 'order: row/column counts, then business keys and order, then value by value. Deeper layers are skipped when a '
      + 'shallower one fails, so the result names the root cause instead of flooding rows. Supports .sas7bdat, .xpt, '
      + '.xlsx, .csv. Writes a Markdown report under out\\ and returns the verdict plus counts. Exit codes: 0 identical, '
      + '1 differences, 2 the comparison could not run.',
    parameters: {
      p: { type: 'string', required: true, description: 'Production dataset path.' },
      v: { type: 'string', required: true, description: 'Validation dataset path.' },
      keys: { type: 'string', required: true, description: 'Business keys, comma separated, e.g. USUBJID,PARAMN,ATPTN.' },
      out: { type: 'string', description: 'Output prefix for the report; defaults to out\\pv_<timestamp> under the session directory.' },
      vars: { type: 'string', description: 'Optional comma-separated variables to compare.' },
      sheet: { type: 'string', description: 'Worksheet name for .xlsx input.' },
      stripChar: { type: 'boolean', description: 'Ignore leading/trailing blanks in character comparisons.' },
      rtol: { type: 'number', description: 'Relative tolerance for numeric values; default 1e-9.' },
      atol: { type: 'number', description: 'Absolute tolerance for numeric values; default 1e-12.' },
      encoding: { type: 'string', description: 'Character decoding for SAS/XPT input: utf-8 (default) or gbk.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['exitCode', 'verdict', 'reportPath', 'consoleTail'],
        properties: {
          exitCode: { type: 'integer' },
          verdict: { type: 'string', description: 'IDENTICAL or DIFFERENCES FOUND.' },
          reportPath: { type: 'string' },
          consoleTail: { type: 'string' },
        },
      },
      render: (_args, value) => text(value.verdict + '  (exit ' + value.exitCode + ')\nreport: ' + value.reportPath),
    },
    async execute(args, exec) {
      const base = await sessionDir(ctx, exec)
      const allowOutside = cfg.allowOutsideWorkspace === true
      const pPath = resolveInput(args.p, base, allowOutside, 'p')
      const vPath = resolveInput(args.v, base, allowOutside, 'v')
      if (!existsSync(pPath)) throw new Error('P dataset not found: ' + pPath)
      if (!existsSync(vPath)) throw new Error('V dataset not found: ' + vPath)
      const outPrefix = args.out
        ? resolveInput(args.out, base, allowOutside, 'out')
        : join(base, 'out', 'pv_' + timestamp())
      ensureDirs([dirname(outPrefix)])
      const script = join(RESOURCES, 'scripts', 'pv_compare.py')
      if (!existsSync(script)) throw new Error('bundled pv_compare.py is missing: ' + script)
      const argv = [script, '--p', pPath, '--v', vPath, '--keys', args.keys, '--out', outPrefix]
      if (args.vars) argv.push('--vars', args.vars)
      if (args.sheet) argv.push('--sheet', args.sheet)
      if (args.stripChar) argv.push('--strip-char')
      if (args.rtol !== undefined) argv.push('--rtol', String(args.rtol))
      if (args.atol !== undefined) argv.push('--atol', String(args.atol))
      if (args.encoding) argv.push('--encoding', args.encoding)
      const run = await runProcess(pythonPath(cfg), argv, {
        cwd: base,
        timeoutMs: Math.max(30, Number(cfg.timeoutSec) || 600) * 1000,
        signal: exec.signal,
        maxCaptureBytes: 60000,
      })
      const reportPath = outPrefix + '.md'
      const resultLine = /result:\s*\*\*(.+?)\*\*/.exec(run.stdout)
      const verdict = resultLine ? resultLine[1].trim() : (run.code === 0 ? 'IDENTICAL' : 'DIFFERENCES FOUND')
      const tail = (run.stdout || '').split(/\r?\n/).slice(-40).join('\n')
      return {
        exitCode: run.code === null ? -1 : run.code,
        verdict,
        reportPath,
        consoleTail: tail + (run.stderr ? '\n' + run.stderr.slice(-2000) : ''),
      }
    },
    presentCall: (args) => ({ card: 'generic', title: 'P/V three-layer compare', kind: 'search', rawInput: { p: args.p, v: args.v, keys: args.keys } }),
  }))

  register(defineTool({
    name: 'project_init',
    description:
      'Create the DSH-ready skeleton for a clinical SAS project directory: AGENTS.md, handoff.md, decisions.md, '
      + 'todo.md, the checklist and prompt library, plus scripts\\sas_run.cmd, scripts\\project_check.ps1, '
      + 'scripts\\pv_compare.py and the out/deliver/docs directories. Existing files are never overwritten, so '
      + 'it is safe to re-run.',
    parameters: {
      dir: { type: 'string', required: true, description: 'Project directory, relative to the session directory or absolute inside it.' },
      includeScripts: { type: 'boolean', description: 'Copy the runner and comparison scripts into <dir>\\scripts; default true.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['dir', 'createdCount', 'skippedCount', 'created', 'skipped', 'nextSteps'],
        properties: {
          dir: { type: 'string' },
          createdCount: { type: 'integer' },
          skippedCount: { type: 'integer' },
          created: { type: 'array', items: { type: 'string' } },
          skipped: { type: 'array', items: { type: 'string' } },
          nextSteps: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => text('Project skeleton ready: ' + value.dir + '\ncreated=' + value.createdCount + ' skipped=' + value.skippedCount),
    },
    async execute(args, exec) {
      const base = await sessionDir(ctx, exec)
      const target = resolveInput(args.dir, base, cfg.allowOutsideWorkspace === true, 'dir')
      ensureDirs([target, join(target, 'scripts'), join(target, 'out'), join(target, 'deliver'), join(target, 'docs')])
      const staged = stageTree(join(RESOURCES, 'templates'), target)
      if (args.includeScripts !== false) {
        const scripts = stageTree(join(RESOURCES, 'scripts'), join(target, 'scripts'))
        staged.created.push(...scripts.created)
        staged.skipped.push(...scripts.skipped)
      }
      return {
        dir: target,
        createdCount: staged.created.length,
        skippedCount: staged.skipped.length,
        created: staged.created.slice(0, 40),
        skipped: staged.skipped.slice(0, 40),
        nextSteps: [
          'Add this directory as a DSH workspace (one workspace per project).',
          'Fill AGENTS.md project identity, decisions.md first 3-5 rules, handoff.md background.',
          'Run scripts\\project_check.ps1 -ProjectDir "' + target + '" from the project workspace.',
          'New session: read @handoff.md and @decisions.md, then state this round goal.',
        ],
      }
    },
    presentCall: (args) => ({ card: 'generic', title: 'Init clinical SAS project', kind: 'other', rawInput: { dir: args.dir } }),
  }))
}
