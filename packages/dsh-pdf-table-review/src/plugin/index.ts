import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createTools } from './tools.js'

export const name = 'dsh-pdf-table'
export const inject = ['tools']

/** Local write root: `$DSH_PDF_TABLE_HOME`, else `$DSH_HOME/dsh-pdf-table`. */
export function resolveBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DSH_PDF_TABLE_HOME?.trim()
  if (override) return override
  const dshHome = env.DSH_HOME?.trim()
  return path.join(dshHome || process.cwd(), 'dsh-pdf-table')
}

/**
 * Read roots: `$DSH_PDF_TABLE_INPUT_ROOTS` (path-delimited).
 * Local fork: unset means no input-root restriction (same permissive read
 * behaviour as this fork on 0.2.2), so out-of-workspace aCRF files stay usable.
 * When set, the upstream realpath containment check is enforced unchanged.
 */
export function resolveInputRoots(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const raw = env.DSH_PDF_TABLE_INPUT_ROOTS?.trim()
  if (!raw) return undefined
  const parts = raw.split(path.delimiter)
  return parts.map((part) => part.trim()).filter((part) => part !== '').map((part) => path.resolve(part))
}

/** Page cap: `$DSH_PDF_TABLE_MAX_PAGES`, default 1000. */
export function resolveMaxPages(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.DSH_PDF_TABLE_MAX_PAGES)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1000
}

export async function apply(ctx: Context): Promise<void> {
  for (const tool of createTools({ baseDir: resolveBaseDir(), inputRoots: resolveInputRoots(), maxPages: resolveMaxPages() })) ctx.tools.register(tool)
}
