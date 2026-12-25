import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { openPdf, readReviews } from '../lib/core/pdf.js'
import { createTools } from '../lib/plugin/tools.js'
import { buildAnnotatedPdf, writePdfBytes } from './helpers/pdf-fixtures.mjs'

const tools = Object.fromEntries(createTools({ baseDir: path.join(os.tmpdir(), 'dsh-pdf-table-annotation-unit') }).map((tool) => [tool.name, tool]))
const exec = { callId: 'annotation-test' }

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-table-annotation-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('pdf_inspect reports annotation counts without counting annotation text as text-layer chars', async (t) => {
  const dir = await tempDir(t)
  const file = await writePdfBytes(dir, 'annotated.pdf', await buildAnnotatedPdf())
  const result = await tools['pdf_inspect'].execute({ path: file }, exec)
  assert.equal(result.has_text_layer, true)
  assert.deepEqual(result.annotated_pages, [1])
  assert.deepEqual(result.annotation_counts, { textbox: 2, box: 1, arrow: 1, line: 0, strikeout: 0, other: 0, textbox_chars: 9 })
  // The page text layer holds only the drawn page text; ALPHA/BETA (9 chars) are annotations.
  assert.ok(result.total_chars < 40, `annotation text must not inflate total_chars: ${result.total_chars}`)
  assert.match(String(tools['pdf_inspect'].output.render({}, result)[0].text), /Annotation layer: 2 textbox/)
})

test('readReviews resolves a Line arrow from the raw ordered /L and /LE: BETA -> ALPHA', async (t) => {
  const dir = await tempDir(t)
  const file = await writePdfBytes(dir, 'annotated.pdf', await buildAnnotatedPdf())
  const pdf = await openPdf(file)
  let reviews
  try {
    reviews = await readReviews(pdf, [1])
  } finally {
    await pdf.close()
  }
  assert.equal(reviews.length, 1)
  const review = reviews[0]
  assert.deepEqual(review.summary, { textbox: 2, box: 1, arrow: 1, line: 0, strikeout: 0, other: 0, textbox_chars: 9 })
  const texts = review.annotations.filter((a) => a.kind === 'textbox').map((a) => a.text)
  assert.deepEqual(texts, ['ALPHA', 'BETA'])
  const square = review.annotations.find((a) => a.kind === 'box')
  assert.equal(square.color_hex, '#FF0000')
  assert.deepEqual(review.boxes[0].contains_text, ['Box note'])
  assert.equal(review.arrows.length, 1)
  const arrow = review.arrows[0]
  assert.deepEqual(arrow.end_styles, ['OpenArrow', 'None'])
  // pdf-lib wrote /L [180 630 240 630] (PDF bottom-left origin). In page space:
  // head is the first point with the OpenArrow end, tail is the second point.
  assert.deepEqual(arrow.head, [180, 212])
  assert.deepEqual(arrow.tail, [240, 212])
  assert.equal(arrow.direction_unknown, undefined)
  assert.equal(arrow.from?.kind, 'textbox')
  assert.equal(arrow.from?.text, 'BETA')
  assert.equal(arrow.to?.kind, 'textbox')
  assert.equal(arrow.to?.text, 'ALPHA')
  assert.equal(arrow.from?.distance, 0)
  assert.equal(arrow.to?.distance, 0)
})

test('pdf_annotations tool renders textbox texts, geometry and the resolved arrow direction', async (t) => {
  const dir = await tempDir(t)
  const file = await writePdfBytes(dir, 'annotated.pdf', await buildAnnotatedPdf())
  const result = await tools['pdf_annotations'].execute({ path: file }, exec)
  assert.deepEqual(result.pages, [1])
  assert.deepEqual(result.textbox_pages, [1])
  assert.match(result.text, /Page 1 \(595×842 pt\) — 2 textbox, 1 box, 1 arrow/)
  assert.match(result.text, /"ALPHA"/)
  assert.match(result.text, /"BETA"/)
  assert.match(result.text, /Arrow #10: tail=\[240, 212\] -> head=\[180, 212\] end_styles=\["OpenArrow","None"\]/)
  assert.match(result.text, /from: textbox #8 "BETA" \(dist 0pt\)/)
  assert.match(result.text, /to:   textbox #7 "ALPHA" \(dist 0pt\)/)
})

test('pdf_tables keeps the text-layer table contract even when annotations exist', async (t) => {
  const dir = await tempDir(t)
  const file = await writePdfBytes(dir, 'annotated.pdf', await buildAnnotatedPdf())
  await assert.rejects(() => tools['pdf_tables'].execute({ path: file }, exec), /E_PDF_NO_TABLE/)
  await assert.rejects(() => tools['pdf_annotations'].execute({ path: file, pages: [2] }, exec), /E_PDF_PAGE_RANGE/)
})
