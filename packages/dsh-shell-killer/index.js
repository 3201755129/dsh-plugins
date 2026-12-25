/**
 * Shell Killer: Host-only tools for annotating clinical TFL shell docx files.
 *
 * The annotation engine is the Python package bundled under ./python. Every
 * write goes to a new .docx; the source path is never used as output.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool } from './lib/tool-kit.js'

export const name = 'shell-killer'
export const inject = ['tools']

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const BUNDLED_PY = join(PLUGIN_DIR, 'python')
const SIBLING_SRC = resolve(PLUGIN_DIR, '..', 'src')
const PYTHONPATH = existsSync(join(BUNDLED_PY, 'shell_killer', '__init__.py')) ? BUNDLED_PY : SIBLING_SRC

function addRuntimeCandidates(out, runtimeRoot) {
  if (!runtimeRoot) return
  const base = join(runtimeRoot, 'dependencies', 'python')
  if (process.platform === 'win32') {
    for (const rel of ['python.exe', 'Scripts/python.exe']) {
      const p = join(base, ...rel.split('/'))
      if (existsSync(p) && !out.includes(p)) out.push(p)
    }
  } else {
    for (const rel of ['bin/python3', 'bin/python', 'python3', 'python']) {
      const p = join(base, ...rel.split('/'))
      if (existsSync(p) && !out.includes(p)) out.push(p)
    }
  }
}

function pythonCandidates(cfg) {
  const out = []
  const add = (p) => { if (p && !out.includes(p)) out.push(p) }
  if (cfg.pythonExe) add(cfg.pythonExe)
  add(process.env.SHELL_KILLER_PYTHON)
  addRuntimeCandidates(out, process.env.DSH_PRIMARY_RUNTIME)
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  addRuntimeCandidates(out, join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime'))
  try {
    for (const entry of readdirSync(join(dshHome, 'dsh-runtimes'))) {
      addRuntimeCandidates(out, join(dshHome, 'dsh-runtimes', entry))
    }
  } catch { /* no primary runtime installed */ }
  add('python')
  add('python3')
  return out
}

function probePython(exe) {
  return new Promise((resolve) => {
    execFile(
      exe,
      ['-c', 'import docx, lxml; print("SHELL_KILLER_PY_OK")'],
      { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 },
      (error, stdout) => resolve(!error && String(stdout).includes('SHELL_KILLER_PY_OK')),
    )
  })
}

async function resolvePython(cfg) {
  for (const candidate of pythonCandidates(cfg)) {
    if (await probePython(candidate)) return candidate
  }
  throw new Error(
    'No usable Python 3.10+ with python-docx and lxml was found. '
    + 'DSH Desktop normally provides its bundled Python primary runtime; update DSH Desktop if it is missing. '
    + 'For a non-Desktop profile, install those two packages or set SHELL_KILLER_PYTHON to a suitable python executable.',
  )
}

async function sessionDir(ctx, exec) {
  const wd = ctx.get('workingDirectory')
  if (wd !== undefined && exec.agent !== undefined) {
    try { return await wd.ensure(exec.agent) } catch { /* fall through */ }
  }
  return process.cwd()
}

function absolute(raw, base) {
  return resolve(isAbsolute(raw) ? raw : join(base, raw))
}

function tempReportPath(prefix) {
  return join(mkdtempSync(join(tmpdir(), prefix)), 'report.json')
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function runCli(python, argv, cwd, signal) {
  return new Promise((resolve) => {
    execFile(
      python,
      ['-X', 'utf8', '-m', 'shell_killer', ...argv],
      {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        signal,
        env: {
          ...process.env,
          PYTHONPATH: [PYTHONPATH, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
        },
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          resolve({ code: 1, stdout: String(stdout || ''), stderr: String(stderr || error.message) })
          return
        }
        resolve({ code: error ? error.code : 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
      },
    )
  })
}

function reviewList(report) {
  const issues = []
  for (const item of report.items || []) {
    for (const issue of item.issues || []) {
      if (issue.severity === 'warning' || issue.severity === 'error') {
        issues.push({
          index: item.index,
          kind: item.kind,
          title: item.title,
          severity: issue.severity,
          code: issue.code,
          message: issue.message,
        })
      }
    }
  }
  return issues
}

const text = (value) => [{ type: 'text', text: value }]
const jsonText = (value) => text(JSON.stringify(value, null, 2))

export function apply(ctx, config) {
  const cfg = config || {}
  let pythonPromise
  const pythonFor = () => {
    if (!pythonPromise) pythonPromise = resolvePython(cfg)
    return pythonPromise
  }
  const register = (definition) => {
    ctx.effect(() => {
      const dispose = ctx.tools.register(definition)
      return () => dispose()
    })
  }

  register(defineTool({
    name: 'shell_killer_inspect',
    description:
      'Read a clinical TFL shell .docx and report how many tables, listings and figures were found, '
      + 'what macro lines would be generated, and which items need review. This is read-only. '
      + 'Always inspect a new shell family before annotating it. For full details, pass report to save '
      + 'the audit JSON; for one item, pass its 1-based index as item. Column-header (纵标目) alignment '
      + 'is never guessed: if labelAlignment.specified is false, ask the user whether to use left '
      + '($R\'\\ql \') or center (no markup), then pass label_alignment to inspect and annotate.',
    parameters: {
      input: { type: 'string', required: true, description: 'Shell .docx path, relative to the session directory or absolute.' },
      spec: { type: 'string', description: 'Optional JSON file with figure column overrides and listing overrides (figures/listing_by sections; top-level label_alignment left|center).' },
      label_alignment: { type: 'string', enum: ['left', 'center'], description: 'User-confirmed column-header alignment: left adds $R\'\\ql \' before every COLn label; center adds no alignment markup. Ask the user before choosing; omit only for a read-only inspect.' },
      report: { type: 'string', description: 'Optional path for the full JSON inspection report.' },
      item: { type: 'integer', description: 'Optional 1-based TFL index whose complete macro lines should be returned.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => jsonText(value),
    },
    async execute(args, exec) {
      if (!existsSync(args.input)) throw new Error('input shell not found: ' + args.input)
      const base = await sessionDir(ctx, exec)
      const input = absolute(args.input, base)
      const reportPath = args.report ? absolute(args.report, base) : tempReportPath('shell-killer-inspect-')
      const argv = ['inspect', input, '--json', reportPath]
      if (args.spec) argv.push('--spec', absolute(args.spec, base))
      if (args.label_alignment) argv.push('--label-alignment', args.label_alignment)
      const python = await pythonFor()
      const run = await runCli(python, argv, base, exec.signal)
      if (run.code !== 0 && run.code !== 1) throw new Error('shell_killer inspect failed: ' + run.stderr.slice(-3000))
      if (!existsSync(reportPath)) throw new Error('inspection report was not written: ' + run.stderr.slice(-2000))
      const report = readJson(reportPath)
      const result = {
        summary: report.summary,
        issues: reviewList(report),
        labelAlignment: report.label_alignment,
        needsUserConfirmation: report.label_alignment?.question || null,
        reportPath,
      }
      if (args.item !== undefined) {
        result.item = report.items.find((x) => x.index === args.item) || null
      }
      return result
    },
    presentCall: (args) => ({ card: 'terminal', title: 'Inspect TFL shell', description: 'shell_killer_inspect ' + args.input }),
  }))

  register(defineTool({
    name: 'shell_killer_annotate',
    description:
      'Generate a new annotated .docx from a clinical TFL shell. Adds green italic 10 pt SimSun SAS '
      + 'macro lines, validates original content and formatting, and never overwrites the input. '
      + 'The result includes validation checks and a link to the audit report. Review figure warnings: '
      + 'optional K_F columns are inferred from shell text and can be overridden with spec. '
      + 'Column-header alignment is mandatory: ask the user for left or center unless already confirmed; '
      + 'annotate refuses to generate when alignment is unspecified.',
    parameters: {
      input: { type: 'string', required: true, description: 'Shell .docx path, relative to the session directory or absolute.' },
      output: { type: 'string', description: 'New .docx path; default adds _annotated to the input filename.' },
      spec: { type: 'string', description: 'Optional JSON file with figure column overrides; top-level label_alignment left|center or label_alignment_by.' },
      label_alignment: { type: 'string', enum: ['left', 'center'], description: 'User-confirmed column-header alignment. Required unless supplied by spec; left adds $R\'\\ql \' before every COLn label, center adds none.' },
      report: { type: 'string', description: 'Optional audit JSON path; default is the output name with .audit.json.' },
      overwrite: { type: 'boolean', description: 'Allow replacing an existing output (never the source). Default false.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => jsonText(value),
    },
    async execute(args, exec) {
      if (!existsSync(args.input)) throw new Error('input shell not found: ' + args.input)
      const base = await sessionDir(ctx, exec)
      const input = absolute(args.input, base)
      const output = args.output
        ? absolute(args.output, base)
        : input.replace(/\.docx$/i, '_annotated.docx')
      if (resolve(output).toLowerCase() === resolve(input).toLowerCase()) {
        throw new Error('output must be a new path; the source shell cannot be overwritten')
      }
      const reportPath = args.report
        ? absolute(args.report, base)
        : output.replace(/\.docx$/i, '') + '.audit.json'
      const argv = ['annotate', input, '--output', output, '--json', reportPath]
      if (args.spec) argv.push('--spec', absolute(args.spec, base))
      if (args.label_alignment) argv.push('--label-alignment', args.label_alignment)
      if (args.overwrite === true) argv.push('--overwrite')
      const python = await pythonFor()
      const run = await runCli(python, argv, base, exec.signal)
      if (run.code !== 0) {
        throw new Error('shell_killer annotate failed (exit ' + run.code + '): '
          + run.stderr.slice(-3000) + (run.stdout ? '\n' + run.stdout.slice(-2000) : ''))
      }
      const report = existsSync(reportPath) ? readJson(reportPath) : null
      if (!report) throw new Error('annotation finished but audit report was not found: ' + reportPath)
      return {
        summary: report.summary,
        output,
        auditReport: reportPath,
        labelAlignment: report.label_alignment,
        validation: report.validation,
        issues: reviewList(report),
      }
    },
    presentCall: (args) => ({ card: 'terminal', title: 'Annotate TFL shell', description: 'shell_killer_annotate ' + args.input }),
  }))
}
