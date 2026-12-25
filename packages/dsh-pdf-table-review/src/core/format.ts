// Model-readable formatting for the annotation-aware PDF tools.
import type { PdfAnnotation, PdfPageReview, ResolvedLink } from './annotations.js'

export interface ToolTextbox {
  text: string
  rect: number[]
}

export interface ToolAnnotatedTable {
  page: number
  rows: string[][]
  textboxes: ToolTextbox[]
  annotation_report: string
}

export interface ToolTablesValue {
  tables: ToolAnnotatedTable[]
  rows: number
  textboxes: number
}

const N = (v: number): string => (Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100))
export const R = (rect: readonly number[]): string => `[${rect.map(N).join(', ')}]`

function authors(a: PdfAnnotation): string {
  const bits: string[] = []
  if (a.author) bits.push(`author=${JSON.stringify(a.author)}`)
  if (a.color_hex) bits.push(`color=${a.color_hex}`)
  if (a.created) bits.push(`created=${a.created}`)
  if (a.modified) bits.push(`modified=${a.modified}`)
  return bits.length ? ' ' + bits.join(' ') : ''
}

function linkLine(link: ResolvedLink): string {
  const distance = `(dist ${N(link.distance)}pt${link.ambiguous ? ', AMBIGUOUS' : ''})`
  if (link.kind === 'textbox') return `textbox #${String(link.id ?? '').replace(/R$/, '')} ${JSON.stringify(link.text ?? '')} ${distance}`
  if (link.kind === 'box') return `box #${String(link.id ?? '').replace(/R$/, '')} ${link.subtype ?? ''} ${distance}`
  return `page-text ${JSON.stringify(link.text ?? '')} ${distance}`
}

/** Format one page review (returned by pdf.pageReview) as compact model-readable text. */
export function formatReview(review: PdfPageReview, { heading = '##' }: { heading?: string } = {}): string {
  const s = review.summary
  const lines: string[] = []
  lines.push(`${heading} Page ${review.page} (${N(review.size[0])}×${N(review.size[1])} pt) — ${s.textbox} textbox, ${s.box} box, ${s.arrow} arrow, ${s.line} plain line, ${s.strikeout} strikeout`)
  const boxes = review.annotations.filter((a) => a.kind === 'textbox')
  if (boxes.length) {
    lines.push('Textboxes (FreeText annotations; rect=[x0,y0,x1,y1], page pt from top-left):')
    for (const a of boxes) lines.push(`  #${String(a.id).replace(/R$/, '')} ${JSON.stringify(a.text ?? '')} rect=${R(a.rect)}${authors(a)}`)
  }
  for (const b of review.boxes) {
    const orig = review.annotations.find((a) => a.id === b.id)
    lines.push(`Box #${String(b.id).replace(/R$/, '')} ${b.subtype} rect=${R(b.rect)}${orig?.color_hex ? ` color=${orig.color_hex}` : ''}${b.contains_text ? ` contains_page_text=${JSON.stringify(b.contains_text)}` : ''}`)
  }
  for (const a of review.annotations.filter((x) => x.kind === 'line')) {
    lines.push(`Plain line #${String(a.id).replace(/R$/, '')} points=${JSON.stringify(a.points)} end_styles=${JSON.stringify(a.end_styles)}${authors(a)}`)
  }
  for (const ar of review.arrows) {
    lines.push(`Arrow #${String(ar.id).replace(/R$/, '')}: tail=${R(ar.tail)} -> head=${R(ar.head)} end_styles=${JSON.stringify(ar.end_styles)}${ar.direction_unknown ? ' [DIRECTION UNKNOWN]' : ''}`)
    lines.push(`  from: ${ar.from ? linkLine(ar.from) : '(unresolved)'}`)
    lines.push(`  to:   ${ar.to ? linkLine(ar.to) : '(unresolved)'}`)
    if (ar.unresolved_hint) {
      lines.push(`  note: no link within threshold for ${ar.unresolved_hint} (textbox/text 30pt, box border 20pt); nearest unlinked hint:`)
      if (ar.hint_from) lines.push(`    tail nearest (unlinked): ${linkLine(ar.hint_from)} rect=${R(ar.hint_from.rect)}`)
      if (ar.hint_to) lines.push(`    head nearest (unlinked): ${linkLine(ar.hint_to)} rect=${R(ar.hint_to.rect)}`)
    }
    for (const side of ['from', 'to'] as const) {
      const alt = ar[side]?.alternate
      if (!alt) continue
      const label = alt.kind === 'textbox' ? `textbox ${JSON.stringify(alt.text ?? '')}` : alt.kind === 'text' ? `page-text ${JSON.stringify(alt.text ?? '')}` : `box ${alt.id ?? ''}`
      lines.push(`  near-tie ${side}: ${label} rect=${R(alt.rect)}`)
    }
  }
  for (const so of review.strikeouts) {
    lines.push(`StrikeOut #${String(so.id).replace(/R$/, '')} rect=${R(so.rect)}${so.covers_text ? ` covers_page_text=${JSON.stringify(so.covers_text)}` : ''}`)
  }
  return lines.join('\n')
}

/** Format the chosen pages for pdf_annotations. */
export function formatReviewDocument(reviews: readonly PdfPageReview[], note?: string): string {
  const parts: string[] = []
  parts.push(note ?? 'PDF annotation review. Coordinates are page points (pt) with origin at the TOP-LEFT of each page: x to the right, y down; rect=[x0,y0,x1,y1].')
  parts.push('Arrow direction: "head" is the endpoint with the arrowhead per /LE; "tail" is the other endpoint; the raw, ordered /L array is the source.')
  for (const r of reviews) parts.push('', formatReview(r))
  return parts.join('\n')
}

/** Model-facing text for pdf_tables: real rows plus the annotation layer. */
export function formatTablesValue(value: ToolTablesValue): string {
  const lines: string[] = []
  lines.push(`PDF tables: ${value.tables.length} page(s), ${value.rows} text-layer table row(s), ${value.textboxes} textbox annotation(s) (FreeText) on these pages.`)
  lines.push('Coordinates for annotations: page points (pt), origin top-left, y down, rect=[x0,y0,x1,y1]. Rows are the original text-layer heuristic; annotation text is NOT merged into rows — read the textbox list / annotation layer below or call pdf_annotations.')
  for (const t of value.tables) {
    lines.push('', `## Page ${t.page} — ${t.rows.length} row(s) from the text layer; ${t.textboxes.length} textbox annotation(s)`)
    if (t.rows.length === 0) lines.push('(no multi-column text-layer rows on this page)')
    for (const row of t.rows) lines.push('row: ' + JSON.stringify(row))
    if (t.annotation_report) lines.push(t.annotation_report)
  }
  return lines.join('\n')
}
