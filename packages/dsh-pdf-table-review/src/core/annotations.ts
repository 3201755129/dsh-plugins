// Annotation-layer reading for the local dsh-pdf-table fork.
// pdfjs-dist normalises Line /L coordinates with Util.normalizeRect(), which
// destroys the endpoint order. Direction therefore comes from the raw /L and
// /LE arrays read with pdf-lib; when that is impossible the relation is marked
// "direction_unknown" instead of guessing.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib'
import type { PdfTextItem } from './pdf.js'

export type Rect = [number, number, number, number]
export type Point = [number, number]

export interface RawLine {
  L?: number[]
  LE: string[]
}

/** Per-page map: annotation xref object number (or `direct:<index>`) -> raw Line arrays. */
export type RawLinePageMap = Map<number | string, RawLine>
export type RawLineIndex = RawLinePageMap[]

export interface AnnotationSummary {
  textbox: number
  box: number
  arrow: number
  line: number
  strikeout: number
  other: number
  textbox_chars: number
}

/** One review annotation with page-space geometry (pt; top-left origin, y down). */
export interface PdfAnnotation {
  id: string
  subtype: string
  kind: string
  rect: Rect
  text?: string
  author?: string
  subject?: string
  created?: string
  modified?: string
  color?: number[]
  color_hex?: string
  end_styles?: string[]
  head?: Point
  tail?: Point
  points?: Point[]
  direction_source?: string
  direction_unknown?: boolean
  note?: string
}

export interface EntityRef {
  kind: string
  rect: Rect
  id?: string
  text?: string
  index?: number
  subtype?: string
}

export interface ResolvedLink extends EntityRef {
  distance: number
  ambiguous?: boolean
  alternate?: EntityRef
}

export interface ArrowReview {
  id: string
  tail: Point
  head: Point
  end_styles: string[]
  from?: ResolvedLink
  to?: ResolvedLink
  unresolved_hint?: string
  hint_from?: ResolvedLink
  hint_to?: ResolvedLink
  direction_unknown?: boolean
}

export interface BoxReview {
  id: string
  subtype: string
  rect: Rect
  contains_text?: string[]
}

export interface StrikeoutReview {
  id: string
  rect: Rect
  covers_text?: string[]
}

export interface PageRelations {
  arrows: ArrowReview[]
  boxes: BoxReview[]
  strikeouts: StrikeoutReview[]
}

export interface PdfPageReview extends PageRelations {
  page: number
  size: [number, number]
  annotations: PdfAnnotation[]
  summary: AnnotationSummary
}

const ARROW_ENDINGS = new Set(['OpenArrow', 'ClosedArrow', 'ROpenArrow', 'RClosedArrow', 'OpenArrowRev', 'ClosedArrowRev'])
const SKIP_SUBTYPES = new Set(['Popup', 'Link', 'Widget'])
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

const round = (value: number, digits = 2): number => {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function rgbOf(color: unknown): number[] | undefined {
  if (color === null || color === undefined || typeof color !== 'object') return undefined
  const c = color as Record<number, unknown>
  const out = [Number(c[0]), Number(c[1]), Number(c[2])]
  if (!out.every(isFiniteNumber)) return undefined
  return out.map((value) => Math.round(value))
}

function hex(rgb: number[] | undefined): string | undefined {
  if (!rgb) return undefined
  return '#' + rgb.map((value) => value.toString(16).padStart(2, '0')).join('').toUpperCase()
}

/** Read the original (un-normalised) /L and /LE arrays for every Line annotation. */
export async function buildRawLineIndex(buffer: Uint8Array): Promise<RawLineIndex | undefined> {
  try {
    const libDoc = await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false })
    const index: RawLineIndex = []
    for (const page of libDoc.getPages()) {
      const map: RawLinePageMap = new Map()
      let annots: PDFArray | undefined
      try {
        annots = page.node.Annots()
      } catch {
        annots = undefined
      }
      if (annots instanceof PDFArray) {
        for (let i = 0; i < annots.size(); i += 1) {
          const ref = annots.get(i)
          const dictObj = libDoc.context.lookup(ref)
          if (!(dictObj instanceof PDFDict)) continue
          const subtype = dictObj.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText()
          if (subtype !== 'Line') continue
          const lArr = dictObj.lookupMaybe(PDFName.of('L'), PDFArray)
          const leArr = dictObj.lookupMaybe(PDFName.of('LE'), PDFArray)
          const L: number[] = []
          if (lArr) {
            for (let j = 0; j < lArr.size(); j += 1) {
              const n = lArr.lookupMaybe(j, PDFNumber)?.asNumber()
              if (isFiniteNumber(n)) L.push(n)
            }
          }
          const LE: string[] = []
          if (leArr) {
            for (let j = 0; j < leArr.size(); j += 1) {
              const n = leArr.lookupMaybe(j, PDFName)?.decodeText()
              if (n) LE.push(n)
            }
          }
          map.set(ref instanceof PDFRef ? ref.objectNumber : `direct:${i}`, { L: L.length === 4 ? L : undefined, LE })
        }
      }
      index.push(map)
    }
    return index
  } catch {
    return undefined
  }
}

function rawLineFor(rawIndex: RawLineIndex | undefined, pageNumber: number, id: unknown): RawLine | undefined {
  if (!rawIndex) return undefined
  const map = rawIndex[pageNumber - 1]
  if (!map) return undefined
  const m = /^(\d+)R$/.exec(typeof id === 'string' ? id : '')
  if (m) return map.get(Number(m[1]))
  return undefined
}

function titleOf(a: Record<string, unknown>): string | undefined {
  const obj = a.titleObj as { str?: unknown } | undefined
  if (obj && typeof obj.str === 'string') return obj.str
  return typeof a.title === 'string' ? a.title : undefined
}

function contentsOf(a: Record<string, unknown>): string {
  const obj = a.contentsObj as { str?: unknown } | undefined
  if (obj && typeof obj.str === 'string') return obj.str
  return typeof a.contents === 'string' ? a.contents : ''
}

/**
 * Turn pdfjs annotations into a small, stable, page-space description.
 * Coordinates in the returned objects use the page's TOP-LEFT origin, points,
 * x to the right, y down.  rect = [x0, y0, x1, y1].
 */
export function describeAnnotations(annotations: readonly unknown[], view: readonly number[], rawIndex: RawLineIndex | undefined, pageNumber: number): PdfAnnotation[] {
  const [vx0, , , vy1] = view as [number, number, number, number]
  const toPt = (x: number, y: number): Point => [round(x - vx0), round(vy1 - y)]
  const toRect = (r: readonly number[]): Rect => {
    const x0 = r[0] - vx0
    const x1 = r[2] - vx0
    const y0 = vy1 - r[3]
    const y1 = vy1 - r[1]
    return [round(Math.min(x0, x1)), round(Math.min(y0, y1)), round(Math.max(x0, x1)), round(Math.max(y0, y1))]
  }
  const out: PdfAnnotation[] = []
  for (const item of annotations) {
    const a = item as Record<string, unknown>
    const subtype = typeof a.subtype === 'string' ? a.subtype : ''
    if (!subtype || SKIP_SUBTYPES.has(subtype)) continue
    const rawRect = a.rect
    if (!Array.isArray(rawRect) || rawRect.length !== 4 || !rawRect.every(isFiniteNumber)) continue
    const id = typeof a.id === 'string' ? a.id : ''
    const base: PdfAnnotation = { id, subtype, kind: '', rect: toRect(rawRect) }
    const text = contentsOf(a).replace(/\r\n?/g, '\n').trim()
    if (text) base.text = text
    const author = titleOf(a)
    if (author) base.author = author
    if (typeof a.subject === 'string' && a.subject) base.subject = a.subject
    if (typeof a.creationDate === 'string' && a.creationDate) base.created = a.creationDate
    if (typeof a.modificationDate === 'string' && a.modificationDate) base.modified = a.modificationDate
    const rgb = rgbOf(a.color)
    if (rgb) {
      base.color = rgb
      if (subtype === 'Square' || subtype === 'Line') base.color_hex = hex(rgb)
    }
    if (subtype === 'FreeText') {
      base.kind = 'textbox'
    } else if (subtype === 'Square' || subtype === 'Circle') {
      base.kind = 'box'
    } else if (subtype === 'Line') {
      const raw = rawLineFor(rawIndex, pageNumber, a.id)
      const rawEnds = raw && raw.LE.length > 0 ? raw.LE : undefined
      const ends = (rawEnds ?? (Array.isArray(a.lineEndings) ? (a.lineEndings as unknown[]).map(String) : [])).map((e) => String(e).replace(/^\//, ''))
      const lineCoordinates = Array.isArray(a.lineCoordinates) ? (a.lineCoordinates as unknown[]) : undefined
      const L = raw?.L ?? (lineCoordinates && lineCoordinates.length === 4 && lineCoordinates.every(isFiniteNumber) ? lineCoordinates : undefined)
      base.end_styles = ends.length ? ends : ['None', 'None']
      if (L) {
        const p1 = toPt(L[0], L[1])
        const p2 = toPt(L[2], L[3])
        const firstIsArrow = ARROW_ENDINGS.has(ends[0])
        const secondIsArrow = ARROW_ENDINGS.has(ends[1])
        if (firstIsArrow || secondIsArrow) {
          base.kind = 'arrow'
          // A one-ended arrow: the arrowhead endpoint is "head", the other is "tail".
          if (firstIsArrow && !secondIsArrow) {
            base.head = p1
            base.tail = p2
          } else if (secondIsArrow && !firstIsArrow) {
            base.head = p2
            base.tail = p1
          } else {
            base.head = p1
            base.tail = p2
            base.note = 'both ends have arrowhead styles'
          }
          base.direction_source = raw?.L ? 'raw /L (ordered) + /LE' : 'pdfjs lineCoordinates (normalised bbox; direction not reliable)'
          if (!raw?.L) base.direction_unknown = true
        } else {
          base.kind = 'line'
          base.points = [p1, p2]
        }
      } else {
        base.kind = 'line'
        base.direction_unknown = true
      }
    } else if (subtype === 'StrikeOut') {
      base.kind = 'strikeout'
    } else if (subtype === 'Text' || subtype === 'Note') {
      base.kind = 'note'
    } else {
      base.kind = subtype.toLowerCase()
    }
    out.push(base)
  }
  return out
}

/** Distance from a point to an axis-aligned rectangle (0 when inside or on the border). */
export function pointRectDistance(p: Point, r: Rect): number {
  const dx = p[0] < r[0] ? r[0] - p[0] : p[0] > r[2] ? p[0] - r[2] : 0
  const dy = p[1] < r[1] ? r[1] - p[1] : p[1] > r[3] ? p[1] - r[3] : 0
  return Math.hypot(dx, dy)
}

/** Distance to the border of a box: 0 on/outside, and the distance to the nearest edge when strictly inside. */
export function pointBoxBorderDistance(p: Point, r: Rect): number {
  const inside = p[0] > r[0] && p[0] < r[2] && p[1] > r[1] && p[1] < r[3]
  if (!inside) return pointRectDistance(p, r)
  return Math.min(p[0] - r[0], r[2] - p[0], p[1] - r[1], r[3] - p[1])
}

/** Glyphs such as ○, □ or lone brackets are not good arrow-end anchors; underscores are kept (blank entry fields). */
const SYMBOL_ONLY = /^[\s\u00a0○●□■◯◉◎◇◆（）()\[\]【】\{\}\-—–‐,，.。;；:：/\\|]+$/u

function center(r: Rect): Point {
  return [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2]
}

function area(r: Rect): number {
  return Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1])
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0])
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
  return w > 0 && h > 0 ? w * h : 0
}

type EntityKind = 'textbox' | 'box' | 'text'

interface Entity {
  kind: EntityKind
  rect: Rect
  area: number
  id?: string
  text?: string
  index?: number
  subtype?: string
}

interface Candidate {
  e: Entity
  d: number
  key: string
}

interface Picked {
  entity: Entity
  key: string
  distance: number
  ambiguous: boolean
  alternate?: EntityRef
}

/**
 * Resolve arrow endpoints to the nearest annotation (text box / box) or page
 * text item.  Page text items keep pdfjs text-layer coordinates and are
 * converted to the same top-left page space here.  This is a geometric
 * heuristic: near-ties, weak hits and unresolved ends are reported explicitly.
 */
export function resolveRelations(input: { annotations: PdfAnnotation[]; textItems: readonly PdfTextItem[]; view: readonly number[] }): PageRelations {
  const { annotations, textItems } = input
  const H = input.view[3] - input.view[1]
  const textEntities: Entity[] = textItems
    .map((it, i): Entity | undefined => {
      const t = it.text.replace(/\u00a0/g, ' ').trim()
      if (!t) return undefined
      if (SYMBOL_ONLY.test(t)) return undefined
      const r: Rect = [it.x - input.view[0], H - (it.y + it.height), it.x - input.view[0] + it.width, H - it.y]
      const rounded = r.map((v) => round(v)) as Rect
      return { kind: 'text', index: i, text: t, rect: rounded, area: area(r) }
    })
    .filter((e): e is Entity => e !== undefined)
  const annEntities: Entity[] = annotations
    .filter((a) => a.kind === 'textbox' || a.kind === 'box')
    .map((a) => ({
      kind: a.kind === 'textbox' ? 'textbox' : 'box',
      id: a.id,
      text: a.text,
      subtype: a.kind === 'box' ? a.subtype : undefined,
      rect: a.rect,
      area: area(a.rect),
    }))

  const describe = (e: Entity): EntityRef => {
    const o: EntityRef = { kind: e.kind, rect: e.rect }
    if (e.kind === 'textbox') {
      if (e.id !== undefined) o.id = e.id
      o.text = e.text ?? ''
    } else if (e.kind === 'box') {
      if (e.id !== undefined) o.id = e.id
      if (e.subtype !== undefined) o.subtype = e.subtype
    } else {
      o.text = e.text ?? ''
      if (e.index !== undefined) o.index = e.index
    }
    return o
  }

  const keyOf = (e: Entity): string => (e.kind === 'text' ? `text:${e.index}` : `${e.kind}:${e.id}`)
  // Boxes mostly frame groups of fields. An endpoint strictly inside a box is
  // not "pointing at the box"; only the distance to its border counts, and a
  // box is accepted only within 20pt of the border. Textboxes/text: 30pt.
  const MAX_DISTANCE: Record<string, number> = { textbox: 30, text: 30, box: 20 }
  const rank = (p: Point): Candidate[] =>
    [
      ...annEntities.map((e) => ({ e, d: e.kind === 'box' ? pointBoxBorderDistance(p, e.rect) : pointRectDistance(p, e.rect) })),
      ...textEntities.map((e) => ({ e, d: pointRectDistance(p, e.rect) })),
    ]
      .filter((x) => isFiniteNumber(x.d))
      .sort((a, b) => a.d - b.d || a.e.area - b.e.area)
      .map((x) => ({ ...x, key: keyOf(x.e) }))
  const pick = (ranked: Candidate[], exclude: string[] = []): Picked | undefined => {
    const excluded = new Set(exclude)
    const cand = ranked.filter((x) => !excluded.has(x.key) && x.d <= (MAX_DISTANCE[x.e.kind] ?? 30))
    if (!cand.length) return undefined
    const dMin = cand[0].d
    // near-ties (<1.5pt): prefer an annotation text box, then page text, then a box
    const priority: Record<string, number> = { textbox: 3, text: 2, box: 1 }
    const tied = cand
      .filter((x) => x.d - dMin <= 1.5)
      .sort((a, b) => (priority[b.e.kind] ?? 0) - (priority[a.e.kind] ?? 0) || a.d - b.d || a.e.area - b.e.area)
    const best = tied[0]
    const alt = cand.find((x) => x.key !== best.key && x.d - best.d <= 1.5)
    return { entity: best.e, key: best.key, distance: round(best.d), ambiguous: alt !== undefined, alternate: alt ? describe(alt.e) : undefined }
  }

  const arrows: ArrowReview[] = []
  for (const a of annotations) {
    if (a.kind !== 'arrow' || !a.tail || !a.head) continue
    const rankedTail = rank(a.tail)
    const rankedHead = rank(a.head)
    let from = pick(rankedTail)
    let to = pick(rankedHead)
    // Never report an arrow from an entity to itself: if the two nearest hits
    // are the same entity, use the next plausible candidate for the head, or
    // (when the head has none) drop the tail link rather than self-link it.
    if (from && to && from.key === to.key) {
      const altTo = pick(rankedHead, [to.key])
      if (altTo) to = altTo
      else from = pick(rankedTail, [from.key])
    }
    const link = (n: Picked | undefined): ResolvedLink | undefined =>
      n
        ? {
            ...describe(n.entity),
            distance: n.distance,
            ambiguous: n.ambiguous,
            ...(n.alternate ? { alternate: n.alternate } : {}),
          }
        : undefined
    const hint = (ranked: Candidate[], other: Picked | undefined): Candidate | undefined => ranked.find((x) => !other || x.key !== other.key)
    const hintFrom = from ? undefined : hint(rankedTail, to)
    const hintTo = to ? undefined : hint(rankedHead, from)
    const arrow: ArrowReview = {
      id: a.id,
      tail: a.tail,
      head: a.head,
      end_styles: a.end_styles ?? [],
      from: link(from),
      to: link(to),
      unresolved_hint: [hintFrom ? 'tail' : undefined, hintTo ? 'head' : undefined].filter(Boolean).join(',') || undefined,
      hint_from: hintFrom ? ({ ...describe(hintFrom.e), distance: round(hintFrom.d) } as ResolvedLink) : undefined,
      hint_to: hintTo ? ({ ...describe(hintTo.e), distance: round(hintTo.d) } as ResolvedLink) : undefined,
      direction_unknown: a.direction_unknown === true ? true : undefined,
    }
    arrows.push(arrow)
  }

  // for each box: page text items whose centre lies inside (what the box frames)
  const boxes: BoxReview[] = annotations
    .filter((a) => a.kind === 'box')
    .map((a) => {
      const inside = textEntities
        .filter((e) => {
          const c = center(e.rect)
          return c[0] >= a.rect[0] && c[0] <= a.rect[2] && c[1] >= a.rect[1] && c[1] <= a.rect[3]
        })
        .map((e) => e.text ?? '')
      return { id: a.id, subtype: a.subtype, rect: a.rect, contains_text: inside.length ? inside : undefined }
    })

  // for each strikeout: text items it covers
  const strikeouts: StrikeoutReview[] = annotations
    .filter((a) => a.kind === 'strikeout')
    .map((a) => {
      const covered = textEntities.filter((e) => overlap(a.rect, e.rect) > 0).map((e) => e.text ?? '')
      return { id: a.id, rect: a.rect, covers_text: covered.length ? covered : undefined }
    })
  return { arrows, boxes, strikeouts }
}

export function annotationSummary(annotations: readonly PdfAnnotation[]): AnnotationSummary {
  const counts: AnnotationSummary = { textbox: 0, box: 0, arrow: 0, line: 0, strikeout: 0, other: 0, textbox_chars: 0 }
  for (const a of annotations) {
    if (a.kind === 'textbox') {
      counts.textbox += 1
      counts.textbox_chars += (a.text ?? '').length
    } else if (a.kind === 'box') counts.box += 1
    else if (a.kind === 'arrow') counts.arrow += 1
    else if (a.kind === 'line') counts.line += 1
    else if (a.kind === 'strikeout') counts.strikeout += 1
    else counts.other += 1
  }
  return counts
}
