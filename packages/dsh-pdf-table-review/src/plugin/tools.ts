import { createHash } from 'node:crypto'
import { realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { toCsv } from '../core/csv.js'
import { formatReview, formatReviewDocument, formatTablesValue, type ToolAnnotatedTable, type ToolTablesValue } from '../core/format.js'
import type { PdfPageReview } from '../core/annotations.js'
import { inspectPdf, openPdf, PdfTableError, readReviews, readTables, type PdfInspection } from '../core/pdf.js'
import { safeExportPath } from '../core/safe-path.js'

export interface ToolDeps {
  /** Local write root; the plugin uses `$DSH_HOME/dsh-pdf-table`. */
  baseDir: string
  /** Read roots for input PDFs; when set, paths (after realpath) must stay inside one. */
  inputRoots?: string[]
  /** Maximum accepted page count; defaults to 1000. */
  maxPages?: number
}

interface AnnotationsToolValue {
  text: string
  pages: number[]
  textbox_pages: number[]
}

const text = (value: string) => [{ type: 'text' as const, text: value }]
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function pageRanges(pages: number[]): string {
  if (!pages.length) return '(none)'
  const out: string[] = []
  let start = pages[0]
  let prev = pages[0]
  for (let i = 1; i <= pages.length; i += 1) {
    const cur = pages[i]
    if (cur === prev + 1) {
      prev = cur
      continue
    }
    out.push(start === prev ? String(start) : `${start}-${prev}`)
    start = cur
    prev = cur
  }
  return out.join(', ')
}

export function createTools(deps: ToolDeps) {
  const maxPages = deps.maxPages ?? 1000
  const inputRoots = deps.inputRoots?.map((root) => path.resolve(root))
  const checkedInput = async (filePath: string): Promise<string> => {
    if (inputRoots === undefined || inputRoots.length === 0) return filePath
    const resolved = await realpath(path.resolve(filePath)).catch(() => undefined)
    // Let openPdf report missing/invalid paths with its normal error codes.
    if (resolved === undefined) return filePath
    const roots = await Promise.all(inputRoots.map(async (root) => (await realpath(root).catch(() => root))))
    if (!roots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))) {
      throw new PdfTableError('E_PDF_INPUT_NOT_ALLOWED', resolved)
    }
    return filePath
  }
  const inspect = defineTool({
    name: 'pdf_inspect',
    description: 'Inspect a text-based PDF: page count, text characters per page, text layer presence, and annotation-layer counts (FreeText textboxes, Square boxes, Line arrows, StrikeOut marks). Annotation texts are NOT counted in text-layer characters. No OCR; a scanned PDF fails with E_PDF_NO_TEXT_LAYER.',
    parameters: { path: { type: 'string', required: true } },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pages: { type: 'number', required: true },
          chars_per_page: { type: 'array', items: { type: 'number' }, required: true },
          total_chars: { type: 'number', required: true },
          has_text_layer: { type: 'boolean', required: true },
          pages_without_text: { type: 'array', items: { type: 'number' }, required: true },
          annotation_counts: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              textbox: { type: 'number', required: true },
              box: { type: 'number', required: true },
              arrow: { type: 'number', required: true },
              line: { type: 'number', required: true },
              strikeout: { type: 'number', required: true },
              other: { type: 'number', required: true },
              textbox_chars: { type: 'number', required: true },
            },
          },
          annotated_pages: { type: 'array', items: { type: 'number' }, required: true },
        },
      },
      render: (_args, value: PdfInspection) => {
        const c = value.annotation_counts
        const lines = [
          `PDF ${value.pages} page(s), ${value.total_chars} text-layer chars, text layer ${value.has_text_layer ? 'yes' : 'no'}.`,
          `Annotation layer: ${c.textbox} textbox (FreeText, ${c.textbox_chars} chars), ${c.box} box, ${c.arrow} arrow, ${c.line} plain line, ${c.strikeout} strikeout, ${c.other} other; annotated pages: ${pageRanges(value.annotated_pages)}.`,
        ]
        if (c.textbox + c.box + c.arrow + c.strikeout > 0) {
          lines.push('Call pdf_annotations (optionally pages:[...]) to read textbox texts, boxes, arrows and their tail->head relations. pdf_tables also includes the annotation layer by default.')
        } else {
          lines.push('No review annotation layer found.')
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args) {
      return inspectPdf(await checkedInput(args.path), maxPages)
    },
  })

  const tables = defineTool({
    name: 'pdf_tables',
    description: 'Read the table rows of a text-based PDF page-by-page, with the review annotation layer included by default: rows from getTextContent (same y -> row, x gaps -> columns) plus FreeText textbox texts/rects, Square boxes, Line arrows and resolved tail->head relations. The model-facing result contains the actual rows and annotation text, not just counts. Coordinates: page pt, top-left origin, y down. No OCR.',
    parameters: {
      path: { type: 'string', required: true },
      pages: { type: 'array', items: { type: 'number' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tables: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                page: { type: 'number', required: true },
                rows: { type: 'array', required: true, items: { type: 'array', items: { type: 'string' } } },
                textboxes: {
                  type: 'array',
                  required: true,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      text: { type: 'string', required: true },
                      rect: { type: 'array', required: true, items: { type: 'number' } },
                    },
                  },
                },
                annotation_report: { type: 'string', required: true },
              },
            },
          },
          rows: { type: 'number', required: true },
          textboxes: { type: 'number', required: true },
        },
      },
      render: (_args, value: ToolTablesValue) => text(formatTablesValue(value)),
    },
    async execute(args) {
      const pdf = await openPdf(await checkedInput(args.path), maxPages)
      try {
        const extracted = await readTables(pdf, args.pages)
        const outTables: ToolAnnotatedTable[] = []
        for (const table of extracted) {
          const review: PdfPageReview = await pdf.pageReview(table.page)
          const textboxes = review.annotations.filter((a) => a.kind === 'textbox').map((a) => ({ text: a.text ?? '', rect: a.rect as number[] }))
          const hasReview = review.annotations.some((a) => ['textbox', 'box', 'arrow', 'line', 'strikeout'].includes(a.kind))
          outTables.push({
            page: table.page,
            rows: table.rows,
            textboxes,
            annotation_report: hasReview ? formatReview(review, { heading: '###' }) : '',
          })
        }
        return {
          tables: outTables,
          rows: outTables.reduce((total, table) => total + table.rows.length, 0),
          textboxes: outTables.reduce((total, table) => total + table.textboxes.length, 0),
        }
      } finally {
        await pdf.close()
      }
    },
  })

  const annotations = defineTool({
    name: 'pdf_annotations',
    description: 'Read the review annotation layer of a PDF (pdfjs getAnnotations) with geometry: FreeText textboxes (e.g. aCRF SDTM variable labels), Square boxes, Line arrows and StrikeOut marks. For arrows it reports the arrowhead end (head) and other end (tail) using the raw ordered /L and /LE, plus the nearest textbox/box/page-text at both ends and distances. Coordinates: page pt, top-left origin, x right, y down; rect=[x0,y0,x1,y1]. Use pages:[...] to limit output. No OCR.',
    parameters: {
      path: { type: 'string', required: true },
      pages: { type: 'array', items: { type: 'number' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          pages: { type: 'array', required: true, items: { type: 'number' } },
          textbox_pages: { type: 'array', required: true, items: { type: 'number' } },
        },
      },
      render: (_args, value: AnnotationsToolValue) => text(value.text),
    },
    async execute(args) {
      const pdf = await openPdf(await checkedInput(args.path), maxPages)
      try {
        const reviews = await readReviews(pdf, args.pages)
        const value: AnnotationsToolValue = {
          text: formatReviewDocument(reviews),
          pages: reviews.map((r) => r.page),
          textbox_pages: reviews.filter((r) => r.summary.textbox > 0).map((r) => r.page),
        }
        return value
      } finally {
        await pdf.close()
      }
    },
  })

  const exportCsv = defineTool({
    name: 'pdf_to_csv',
    description: 'Export the text-layer table rows of a text-based PDF to one quoted CSV under $DSH_HOME/dsh-pdf-table/exports; returns the path and sha256. This CSV contains the text-layer rows only (annotation-layer textboxes are not merged; use pdf_annotations or pdf_tables for those). No OCR.',
    parameters: {
      path: { type: 'string', required: true },
      pages: { type: 'array', items: { type: 'number' } },
      filename: { type: 'string' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          sha256: { type: 'string', required: true },
          rows: { type: 'number', required: true },
          bytes: { type: 'number', required: true },
          pages: { type: 'array', items: { type: 'number' }, required: true },
        },
      },
      render: (_args, value: { path: string; rows: number }) => text(`CSV ${value.rows} row(s) -> ${value.path}`),
    },
    async execute(args) {
      const pdf = await openPdf(await checkedInput(args.path), maxPages)
      try {
        const extracted = await readTables(pdf, args.pages)
        const rows = extracted.flatMap((table) => table.rows)
        const csv = toCsv(rows)
        const filename = args.filename ?? `pdf-tables-${pdf.sha256.slice(0, 12)}.csv`
        let filePath: string
        try {
          filePath = await safeExportPath(path.join(deps.baseDir, 'exports'), filename)
        } catch (error) {
          if (error instanceof PdfTableError) throw error
          throw new PdfTableError('E_PDF_EXPORT_FAILED', String(error))
        }
        try {
          await writeFile(filePath, csv, 'utf8')
        } catch (error) {
          throw new PdfTableError('E_PDF_EXPORT_FAILED', String(error))
        }
        return { path: filePath, sha256: sha256(csv), rows: rows.length, bytes: Buffer.byteLength(csv, 'utf8'), pages: extracted.map((table) => table.page) }
      } finally {
        await pdf.close()
      }
    },
  })

  return [inspect, tables, exportCsv, annotations]
}
