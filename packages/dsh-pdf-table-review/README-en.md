<div align="center">

<img src="https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/dsh-pdf-table-tool-card-2026-12-13.png" width="100%" alt="dsh-pdf-table real tool-result card: the pdf_tables call expanded in the DeepSeek Harness Web UI, showing its input arguments and the tool's real output report">

<sub>Real screenshot (2026-12-13, DSH <code>dsh-v0.3.0-rc.1</code>): the Web UI rendering of the <code>pdf_tables</code> tool result, in the same turn as the real <code>pdf_inspect</code> and <code>pdf_to_csv</code> calls — the sample PDF path as input and the tool's genuine output "PDF tables: 1 page(s), 3 table row(s)" on the expanded card; the final summary carries the real 3-row × 4-column table (header Region | Q1 "units" | Q2 | Q3, rows North 120/135/150 and South, East 90/110/130) and the CSV receipt (3 rows, 71 bytes, sha256 <code>c5826d3772fb…</code>). The session is a fixture built from the real tool outputs and loaded by the host, not a mockup.</sub>

# dsh-pdf-table-review (review-annotation fork of dsh-pdf-table)

> **Fork notice:** This package is `@3201755129/dsh-pdf-table-review`, not the upstream `dsh-pdf-table`. It is an independent fork of PerryLink's `dsh-pdf-table@0.2.11` (Apache-2.0) that adds PDF review-annotation reading. Its version line is independent of upstream. Upstream project: <https://github.com/PerryLink/dsh-pdf-table>. This fork is not affiliated with or endorsed by upstream or DeepSeek; report fork-specific issues to this package's maintainer, not only upstream.

**Turn the table inside a text-layer PDF into rows and columns, then export a CSV you can reconcile.**

A local-only PDF table extractor for DeepSeek Harness: `pdf_inspect` checks for a text layer, `pdf_tables` rebuilds rows and columns from item coordinates, `pdf_to_csv` writes a quoted CSV — no network, no model call, no upload, and no OCR.

> **Local fork 0.2.14 (based on upstream v0.2.11, 2026-12-18) — review-annotation support**
>
> This checkout ports our earlier `dsh-pdf-table@0.2.2` enhancement onto upstream `v0.2.11` TypeScript sources (`src/` → `pnpm run build` → `lib/`). Compared with upstream v0.2.11:
> - New `pdf_annotations` tool: reads FreeText textboxes, Square boxes, Line arrows/lines and StrikeOut marks. Coordinates are page points with a top-left origin and y down. Arrow `head` is the end with the arrowhead from the raw ordered `/L` and `/LE`; `tail` is the other end. Endpoints are linked to the nearest textbox / box / page text as a geometric heuristic; near-ties are marked AMBIGUOUS and unresolved ends carry hints.
> - `pdf_inspect` adds `annotation_counts` and `annotated_pages`; annotation text is not counted in `total_chars` (text-layer chars).
> - The model-facing `pdf_tables` render now returns the actual rows, plus the annotation layer by default (`textboxes`, `annotation_report`); `rows` still come only from the original text-layer heuristic.
> - `pdf_to_csv` is unchanged (text-layer rows only); use `pdf_tables` or `pdf_annotations` for annotation text.
> - The upstream v0.2.11 input-root check is kept as an **opt-in**: set `DSH_PDF_TABLE_INPUT_ROOTS` to enforce its realpath containment check; unset means no input-root restriction in this fork (same permissive behaviour as 0.2.2, so `D:\` project aCRFs remain directly readable). The page cap `DSH_PDF_TABLE_MAX_PAGES` (default 1000) still applies.
> - Screenshots and “three tools” prose above/below are upstream v0.2.11 history; this fork registers four tools: `pdf_inspect`, `pdf_tables`, `pdf_to_csv`, `pdf_annotations`.

The upstream baseline was last verified on DeepSeek Harness `dsh-v0.3.0-rc.1` (2026-12-12). This fork passed 40 tests and the 10-row release gate on DeepSeek Harness `0.3.0-rc.4` / Windows x64 (2026-12-22).

[Install](#three-step-setup) · [Configuration](#configuration) · [FAQ](#faq) · [简体中文](README.md) · [English](README-en.md) · [Español](README-es.md) · [Português](README-pt.md) · [हिन्दी](README-hi.md)

[![License](https://img.shields.io/badge/license-Apache--2.0-3366CC?style=flat-square&labelColor=2B3245)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.3.x-4B67B4?style=flat-square&labelColor=2B3245)](#compatibility)
[![Node](https://img.shields.io/badge/node-%3E%3D24.9.0%20%3C25-339933?style=flat-square&labelColor=2B3245)](#compatibility)

```sh
# first download dsh-pdf-table-review-0.2.14.tgz from GitHub Release
dsh plugin --profile <profile> add ./dsh-pdf-table-review-0.2.14.tgz
```

</div>

<sub>Community plugin, not affiliated with DeepSeek. This package is an independent fork of <https://github.com/PerryLink/dsh-pdf-table> (Apache-2.0); the upstream repository remains <https://github.com/PerryLink/dsh-pdf-table>.</sub>

<sub>Status: alpha / public-synthetic / partial / not counted / not GA. No customer data, customer evidence, or production-readiness claim.</sub>

## What it is

In one line: it reads the **text layer** of a local PDF, rebuilds the table from text-item coordinates, and exports a CSV with RFC 4180 quote escaping. It does not OCR, does not analyse layout, does not reconstruct fonts or borders, and does not check amounts or units for you — it only turns "text laid out in rows and columns on one page" into "a CSV someone else can reconcile".

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/dsh-pdf-table-flow-v5-dark.svg">
  <img src="https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/dsh-pdf-table-flow-v5-light.svg" width="100%" alt="dsh-pdf-table structure (R0/R1 two-sided boundary over a coordinate field): inside the R0 read-only panel, report.pdf text items group into rows at y<=3pt, split into cells on x gaps above 6pt, and their starts cluster at 18pt tolerance into columns C1-C4; short rows are padded and a single-block row is dropped as prose, yielding a 3x4 rows[y][x] grid. toCsv() applies RFC 4180 quoting, the text crosses the R1 write boundary through safeExportPath (filename whitelist + realpath) into $DSH_HOME/dsh-pdf-table/exports/ and comes back with a sha256 receipt">
</picture>

- **Fits:** PDFs exported from Word, Excel or report writers that carry a real text layer; one table per page, or pages that share the same column layout; moving a table into CSV for reconciliation, loading or archiving.
- **Does not fit:** scans, photos and image-only PDFs (no text layer); merged cells, cells spanning pages, rotated pages, multi-column prose mixed with tables; layout reconstruction of fonts, colours, borders or formulas; replacing a human check of amounts or units.

```text
report.pdf ──pdf_inspect──▶ pages · chars_per_page · has_text_layer      (R0 read-only)
           ──pdf_tables──▶  rows[y][x]: y within 3pt = row, x gap > 6pt = cell  (R0 read-only)
           ──pdf_to_csv──▶  exports/*.csv + sha256 (RFC 4180 quoting)      (R1 local write)
```

The three tools form one local pipeline: no OCR, no network request, no model call, and the source PDF stays read-only throughout.

## Three-step setup

1. **Install** (download the tarball from GitHub Release):

   ```sh
   # after downloading dsh-pdf-table-review-0.2.14.tgz
   dsh plugin --profile <profile> add ./dsh-pdf-table-review-0.2.14.tgz
   ```

   Download: [the dsh-plugins GitHub Release](https://github.com/3201755129/dsh-plugins/releases/latest). You can also point `plugin_manager` `install_bundle` at the tarball path or URL. The repository's `lib/` is the compiled output; a tarball install uses it directly. To change the sources (`src/`), run `pnpm install --config.nodeLinker=hoisted && pnpm build` in the repository first.

2. **Minimal config** (there are no Config keys; one mounted row is enough):

   ```yaml
   - insert:
       - id: dsh-pdf-table
         name: @3201755129/dsh-pdf-table-review
   ```

3. **Verify it works**:

   ```sh
   dsh --profile <profile> --dump-config | grep dsh-pdf-table
   node samples/quickstart/run.mjs --check
   ```

   The second command runs inside the repo; `quickstart ok` means extraction and CSV escaping are both fine.

**Uninstall**: `dsh plugin --profile <profile> remove @3201755129/dsh-pdf-table-review` (or remove the row from the profile patch).

## Core capabilities

Tool names are stable API; descriptions stay in English to match runtime output.

| Tool | Purpose | Risk |
|---|---|---|
| `pdf_inspect` | Page count, text characters per page, text-layer presence; no text layer raises `E_PDF_NO_TEXT_LAYER` | R0 |
| `pdf_tables` | Cluster text items by y into rows and x gaps into columns; returns `{ page, rows }` per page | R0 |
| `pdf_to_csv` | Write quoted CSV and return path + sha256 | R1 local write |

- **Text-layer coordinate clustering** — items on the same y (within 3pt) form a row, x gaps above 6pt start a new cell, and cell x starts cluster into columns with an 18pt tolerance; rows with a single text block are treated as prose and skipped.
- **Two risk levels** — `pdf_inspect` and `pdf_tables` are R0 (read-only); `pdf_to_csv` is R1 (local write) and always writes under `$DSH_HOME/dsh-pdf-table/exports/`.
- **Controlled export path** — the filename must match `[A-Za-z0-9._-]{1,120}`; `../`, path separators and symlink escapes are rejected (`E_PDF_PATH_INVALID` / `E_PDF_PATH_NOT_ALLOWED`).
- **CSV quote escaping** — fields containing a comma, a double quote, CR or LF are quoted, and embedded quotes are doubled (RFC 4180).
- **sha256 receipt** — `pdf_to_csv` returns the path, `sha256`, row count, byte count and the pages actually exported, so every field can be checked.
- **Errors carry the next action** — twelve stable `E_PDF_*` codes, each rendered as one human sentence plus one next action; see "Error codes".

### Row/column rules used by `pdf_tables`

1. Drop whitespace-only items, sort by y descending; items within 3pt share a row.
2. Sort each row by x; gaps above 6pt start a new cell, smaller gaps merge.
3. Cluster cell x starts across the page with an 18pt tolerance; pad short rows.
4. Rows with a single text block are prose and are skipped.

This is a text-layer heuristic, not a layout-analysis engine; see the limits below. *Observed from `src/core/pdf.ts:274-276`*

## Input

- A local `.pdf` path. The file must have a text layer; run `pdf_inspect` first if unsure.
- A single file up to roughly 50 MB is a sensible local limit (a recommendation, not a hard threshold in code). `pages` selects 1-based pages.
- The PDF is read-only and never modified.
- **Scanned PDFs are not supported**: a missing text layer raises `E_PDF_NO_TEXT_LAYER` and asks for OCR.

## Output

- `pdf_inspect`: `{ pages, chars_per_page, total_chars, has_text_layer, pages_without_text }`.
- `pdf_tables`: `{ tables: [{ page, rows: string[][] }], rows }`; items on the same y form a row, x gaps define columns, and cell text is trimmed.
- `pdf_to_csv`: `{ path, sha256, rows, bytes, pages }`. The file goes to `$DSH_HOME/dsh-pdf-table/exports/` with the default name `pdf-tables-<first 12 sha256 chars>.csv`; the source PDF is untouched.

## Example

Paste this one line into the agent:

```text
把这个 PDF 里的表格提取成 CSV，保留原来的行列结构。
```

Reproduce the bundled sample and compare with the golden file:

```sh
node samples/quickstart/run.mjs --check
```

Real output (screenshot: [`docs/assets/quickstart.png`](docs/assets/quickstart.png); raw log: [`docs/assets/quickstart.log`](docs/assets/quickstart.log)):

![dsh-pdf-table quickstart illustrative terminal-output render](https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/dsh-pdf-table-demo.gif)

*Illustrative mockup — frames rendered from the real command output; not a screenshot.*

*The animated version of the same run.*

```text
dsh-pdf-table quickstart - synthetic text-layer PDF (no OCR, not customer data)
1 page, 138 text chars; text layer yes
table: 3 rows x 4 columns on page 1
header: Region | Q1 "units" | Q2 | Q3
row: North | 120 | 135 | 150
row: South, East | 90 | 110 | 130
CSV exports/table-demo.csv: 3 rows, 71 bytes, sha256 c5826d3772fb...
CSV escaping: comma -> "South, East"; quote -> "Q1 ""units"""
golden samples/quickstart/expected/result.json matches
quickstart ok
```

![dsh-pdf-table quickstart terminal output](https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/quickstart.png)

The exported CSV is exactly the `csv.text` field of the golden file `samples/quickstart/expected/result.json`:

```csv
Region,"Q1 ""units""",Q2,Q3
North,120,135,150
"South, East",90,110,130
```

The sample PDF is a tiny code-generated file: a 3-row × 4-column table plus one prose line. The header `Q1 "units"` and the cell `South, East` deliberately exercise both CSV quote rules; the prose line is dropped by the "single text block = prose" rule. `samples/quickstart/expected/result.json` is the real stdout of `node samples/quickstart/run.mjs --json`, not hand-written.

Tool-surface calls:

```sh
# 1) page count + text layer
#    tool surface: pdf_inspect({ path: "/abs/path/report.pdf" })

# 2) extract table rows
#    tool surface: pdf_tables({ path: "/abs/path/report.pdf", pages: [1] })

# 3) export CSV
#    tool surface: pdf_to_csv({ path: "/abs/path/report.pdf", filename: "report.csv" })
```

## Configuration

This plugin has **no Config keys** — after mounting, everything is available, and the only thing you can change is that one row in the profile patch. All tuning knobs live on the three tools' arguments:

| Tool | Argument | Required | Meaning |
|---|---|---|---|
| `pdf_inspect` | `path` | yes | Absolute path of the PDF to inspect |
| `pdf_tables` | `path` | yes | Absolute path of the PDF to extract |
| `pdf_tables` | `pages` | no | 1-based page array; omitted = every page; an empty array or out-of-range page raises `E_PDF_PAGE_RANGE` |
| `pdf_to_csv` | `path` | yes | Absolute path of the PDF to export |
| `pdf_to_csv` | `pages` | no | Same as above |
| `pdf_to_csv` | `filename` | no | Export filename, `[A-Za-z0-9._-]{1,120}` only; default `pdf-tables-<first 12 sha256 chars>.csv` |

Local write root: `$DSH_HOME/dsh-pdf-table` (exports land in its `exports/`). Tests can override it with `DSH_PDF_TABLE_HOME`; when `DSH_HOME` is unset the plugin falls back to the current working directory (`process.cwd()/dsh-pdf-table`) — *Observed from `src/plugin/index.ts:9-14`*. Input PDFs can be restricted with `DSH_PDF_TABLE_INPUT_ROOTS` (path-delimited, realpath containment); **this fork applies no input-root restriction when it is unset** (upstream v0.2.11 defaults to the current working directory). `DSH_PDF_TABLE_MAX_PAGES` sets the page cap (default 1000).

## FAQ

<details>
<summary>Can it read a scanned PDF?</summary>

No. This package reads the text layer and **does not OCR**. An image-only PDF fails with `E_PDF_NO_TEXT_LAYER`; OCR it first, then run `pdf_inspect` again and check `total_chars > 0`.

</details>

<details>
<summary>Why is a column merged or split?</summary>

First run `node samples/quickstart/run.mjs --check` to rule out an environment problem. Columns come from x gaps between text items: narrow gaps, several text runs inside one cell, or two tables with different layouts on the same page can merge or split columns. Inspect the `rows` from `pdf_tables` and use `pages` to export one page at a time when needed.

</details>

<details>
<summary>Are commas and quotes in cells safe?</summary>

Yes. Fields containing a comma, a double quote, CR or LF are quoted and embedded quotes are doubled (RFC 4180). The sample covers both `South, East` and `Q1 "units"`. Note that this package also neutralises Excel formula prefixes with a leading `'`.

</details>

<details>
<summary>Does it modify or upload my PDF?</summary>

No. It reads the named PDF, writes only under `$DSH_HOME/dsh-pdf-table/exports/`, and never uses the network or a model call. The source PDF's sha256 is only used to build the default filename; nothing is written back to the file.

</details>

<details>
<summary>What does it cost in performance?</summary>

Every call reads the PDF into memory and parses the text layer with the local pdfjs-dist, with no caching, so the cost grows with page and text-item counts. There is no network request, model call or background process, so idle cost is zero. The repo publishes no timing benchmark, and 50 MB should not be treated as a hard cap — split the file or use `pages` if memory is tight.

</details>

## Security boundaries

- **The source PDF is read-only.** `openPdf` only reads the bytes and computes `sha256`; no success or failure path writes back to the source file.
- **One write surface.** `pdf_to_csv` always writes to `$DSH_HOME/dsh-pdf-table/exports/`; the filename passes a whitelist and the resolved path is re-checked through `realpath`, so a symlink cannot redirect the write outside the export directory.
- **No network, no model call.** Parsing happens in-process (pdfjs-dist `5.4.394`): no fetch, no external service, no model call.
- **Fails closed.** No text layer, corrupt file, empty file, encryption, out-of-range pages and write failures all raise a stable error code with a next action instead of silently returning an empty table.
- **Registration is an effect.** The four tools are registered in `apply()` and removed on stop or hot reload.

## Permissions & data

Read: the PDF the user names (sample: `samples/quickstart/input/table-demo.pdf`); nothing else.
Write: `$DSH_HOME/dsh-pdf-table/exports/` only; the source PDF is not modified.
Network: no.
External systems: none.

`pdf_inspect` and `pdf_tables` are **R0** (read-only); `pdf_to_csv` is **R1** (local write, only under `$DSH_HOME/dsh-pdf-table/exports/`). `DSH_PDF_TABLE_HOME` can override the local write root for tests; the default is exactly `$DSH_HOME/dsh-pdf-table`.

## Error codes

| Code | When it appears | Next action |
|---|---|---|
| `E_PDF_PATH_INVALID` | Empty path, a directory, an unreadable path, or an unsafe export filename | Pass an existing absolute `.pdf` path; export only `[A-Za-z0-9._-]` filenames |
| `E_PDF_NOT_FOUND` | The file does not exist | Check spelling and case of the path |
| `E_PDF_EMPTY` | Zero-byte file, or a PDF with zero pages | Use a non-empty, uncorrupted PDF |
| `E_PDF_CORRUPT` | Truncated or incomplete file, or a `.pdf` that is not a PDF | Open it in a reader and "save as" a fresh PDF, then retry |
| `E_PDF_ENCRYPTED` | Password-protected, so the text layer is unreadable | Export a password-free copy with the owner password (this package never guesses passwords) |
| `E_PDF_NO_TEXT_LAYER` | Scanned/image-only PDF with no extractable characters | OCR it into a text PDF first, then run again |
| `E_PDF_NO_TABLE` | Selected pages have text but no extractable table rows | Check pages with `pdf_inspect`; prose-only PDFs are unsupported; a table needs at least one row with two cells |
| `E_PDF_PAGE_LIMIT` | PDF page count exceeds the configured cap (default 1000) | Split the PDF or raise `DSH_PDF_TABLE_MAX_PAGES` |
| `E_PDF_INPUT_NOT_ALLOWED` | PDF path (after realpath) is outside the configured input roots | Move the PDF into an allowed directory or configure `DSH_PDF_TABLE_INPUT_ROOTS` |
| `E_PDF_PAGE_RANGE` | `pages` is empty, not a positive integer, out of range, or an invalid single page | Start at 1 and use the `pages` value returned by `pdf_inspect` |
| `E_PDF_PATH_NOT_ALLOWED` | The export path escapes `exports/` (also after realpath) | Pass a bare filename without `../`, path separators or symlinks |
| `E_PDF_EXPORT_FAILED` | Local write failed: unwritable directory, disk full, etc. | Make sure `$DSH_HOME/dsh-pdf-table` is writable, then retry |

Every message carries one human sentence, a stable code and one next action. Per-code troubleshooting: [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Acceptance evidence

Public/synthetic fixtures live in `samples/quickstart/`; `ACCEPTANCE.csv` records the checks. Every row is `counted=false` except the quickstart row.

| req_id | metric | threshold | actual | pass | source | counted |
|---|---|---|---|---|---|---|
| PDF-A01 | inspect pages/chars | pages=1 chars>0 | pages=1 chars=129 | true | public/synthetic | false |
| PDF-A02 | table 3x4 | 3 rows x 4 cols | 3 rows x 4 cols | true | public/synthetic | false |
| PDF-A03 | page filter | page 2 only | pages=2 | true | public/synthetic | false |
| PDF-A04 | CSV quoting | comma+quote escaped | escaped | true | public/synthetic | false |
| PDF-A05 | CSV sha256 | matches file | c5826d3772fb | true | public/synthetic | false |
| PDF-A06 | scanned PDF error | E_PDF_NO_TEXT_LAYER | E_PDF_NO_TEXT_LAYER | true | public/synthetic | false |
| PDF-A07 | corrupt PDF error | E_PDF_CORRUPT | E_PDF_CORRUPT | true | public/synthetic | false |
| PDF-A08 | empty PDF error | E_PDF_EMPTY | E_PDF_EMPTY | true | public/synthetic | false |
| PDF-A09 | export path safety | traversal rejected | E_PDF_PATH_INVALID | true | public/synthetic | false |
| PS1-QS01 | quickstart golden | 1/1 | 1 | true | synthetic/quickstart | true |

*Fixture-backed rows, not a customer run; no output is invented.*

## Known limitations

- **No OCR:** image-only PDFs must be OCR'd first.
- Coordinate clustering only: merged cells, cross-page cells, rotated pages, vertical text and multi-column prose may be misread.
- One column set per page: two differently shaped tables on the same page can be merged into one column set.
- No numeric/unit/formula validation; fonts, colours and borders are not reconstructed.
- Exported CSV uses RFC 4180 quoting and neutralises Excel formula prefixes with a leading `'` (plain numbers stay numeric).
- Local only: no network, no model call, no upload.
- Public/synthetic samples only; alpha/partial, not counted, no GA or production-readiness claim.

## Interoperability

- **Depends on the `tools` service only** (`inject = ['tools']`): the plugin loads when the profile composes tools, and it provides no service keys, so service-key conflicts are impossible.
- **Tool names carry a `pdf_` prefix**: no bare built-in name is taken. If another plugin also registers `pdf_*` tools, that is a real name collision — check the tool surface with `dsh --profile <profile> --dump-config` before installing.
- **No browser half**: the manifest declares no `dsh.client` (`scripts/lint.mjs` asserts `!pkg.dsh?.client`), so it registers no client slot and does not compete for UI seats.
- **No HTTP routes**: it registers no `webServer` prefix and listens on no port.
- **The patch only inserts itself**: `cordis.patch.yml` has a single `insert` row; it never overwrites built-in rows or mutates globals.

## Compatibility

| Surface | Status |
|---|---|
| Harness | `dsh ^0.3.0-rc.4` |
| Node | `>=24.9.0 <25` |
| Platforms | All; local files only |
| Data | No network, no model call, no upload |

## Ecosystem & quality

- [Domain index](https://perrylink.github.io/dsh-plugins/) (family overview, task-based browsing and package versions)
- [Upstream npm package page](https://www.npmjs.com/package/dsh-pdf-table) (upstream version, downloads and dependency; this fork is distributed through GitHub Releases, not npm)
- [GitHub repository](https://github.com/PerryLink/dsh-pdf-table) (issues, Actions and releases)
- Runtime dependency [pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist) `5.4.394` (local text-layer parsing only, no network request)

## Related work

- [dsh-ghg](https://github.com/PerryLink/dsh-ghg) (also reads PDF text with pdfjs-dist)
- [dsh-pim-lint](https://github.com/PerryLink/dsh-pim-lint) (CSV validation tools)

## Development

```sh
pnpm install --frozen-lockfile
pnpm build && pnpm lint && pnpm typecheck
node --test test/*.test.mjs
node scripts/gate.mjs
```

Local fork version `0.2.14` (upstream baseline v0.2.11). Release gate: `node scripts/gate.mjs` (metadata lint + every public acceptance row); `pnpm run check` aggregates lint/typecheck/test/gate. On Windows without symlink privilege the `safe-path` symlink test may fail with EPERM; run in an environment with that privilege or report it as not passed.

| Path | Contents |
|---|---|
| `src/core/pdf.ts` | pdfjs loading, text items, row/column clustering, twelve stable error codes |
| `src/core/csv.ts` | RFC 4180 field escaping and CSV assembly |
| `src/core/safe-path.ts` | Export filename whitelist and directory-escape checks |
| `src/plugin/index.ts` | `resolveBaseDir` (`DSH_PDF_TABLE_HOME` / `DSH_HOME`) and `apply` |
| `src/plugin/tools.ts` | The `pdf_inspect` / `pdf_tables` / `pdf_to_csv` / `pdf_annotations` tool surface |
| `test/*.test.mjs` | 32 `node --test` cases (CSV, PDF, paths, plugin smoke, quickstart) |
| `samples/quickstart/` | Synthetic PDF, golden `expected/result.json` and the replay script |
| `docs/assets/` | Diagrams plus the illustrative terminal-output render (`quickstart.png` / `quickstart.log`) |

The README hero is now a **real tool-result-card screenshot**, `docs/assets/dsh-pdf-table-tool-card-2026-12-13.png`: the tool's genuine output on the shipped `samples/quickstart` sample was turned by `make-session.mjs` into a host-validated v4 session fixture, rendered by the DSH v0.3.0-rc.1 Web UI in an isolated `DSH_HOME`, and captured with Playwright (2026-12-13; capture pipeline: [`00-live/fleet-2026-12-13/assets/toolview-capture/README.md`](https://github.com/PerryLink/deepseek-community-hub/blob/main/00-live/fleet-2026-12-13/assets/toolview-capture/README.md)). The generated older hero, flow and demo images stay in `docs/assets/` for external links.

The opening hero and the structure figure under "What it is" are both generated by [`scripts/gen-readme-assets.py`](scripts/gen-readme-assets.py): the hero is drawn with Pillow into `docs/assets/dsh-pdf-table-hero-{zh,en}-{light,dark}.webp` (1440×576), the structure figure is hand-written SVG in `docs/assets/dsh-pdf-table-flow-v5-{light,dark}.svg` (1100×660, command tokens only, shared by all five languages). Reproducible with `python scripts/gen-readme-assets.py` (it aborts on a missing font, and on any label that would not fit its box). `docs/assets/quickstart.png` is a real run screenshot kept together with `docs/assets/quickstart.log`; the older `docs/assets/dsh-pdf-table-flow.svg` and the light/dark pair stay so old links never 404, while the README uses the hero and flow-v5.

Topics: `dsh`, `dsh-plugin`, `deepseek-harness`, `deepseek`, `pdf`, `table`, `csv`, `pdfjs`, `perrylink`

## Family & thanks

This project is a member of the DeepSeek Harness plugin family maintained by [PerryLink](https://github.com/PerryLink) (all Apache-2.0). If this plugin helps you, **give it a star** — it unlocks nothing, but it makes the next person find it faster.

- [@PerryLink](https://github.com/PerryLink) — creator and maintainer: text-layer coordinate clustering, the three-tool surface, the quickstart golden sample and the five-language docs.

<details>
<summary>Expand all plugins</summary>

| Plugin | Status |
|---|---|
| **[dsh-aqua-input-check](https://github.com/PerryLink/dsh-aqua-input-check)** |  |
| **[dsh-archive-check](https://github.com/PerryLink/dsh-archive-check)** |  |
| **[dsh-auto-review](https://github.com/PerryLink/dsh-auto-review)** |  |
| **[dsh-autotier](https://github.com/PerryLink/dsh-autotier)** | 🧊 FROZEN — see the repo README |
| **[dsh-background-agents](https://github.com/PerryLink/dsh-background-agents)** | 🚫 RETIRED — see the repo README |
| **[dsh-bid-ca-precheck](https://github.com/PerryLink/dsh-bid-ca-precheck)** |  |
| **[dsh-bid-qual-check](https://github.com/PerryLink/dsh-bid-qual-check)** |  |
| **[dsh-budget](https://github.com/PerryLink/dsh-budget)** | 🧊 FROZEN — see the repo README |
| **[dsh-cert-mcp](https://github.com/PerryLink/dsh-cert-mcp)** | 🧊 FROZEN — see the repo README |
| **[dsh-check-pack](https://github.com/PerryLink/dsh-check-pack)** |  |
| **[dsh-checkpoint-rewind](https://github.com/PerryLink/dsh-checkpoint-rewind)** |  |
| **[dsh-claude-move](https://github.com/PerryLink/dsh-claude-move)** | 🧊 FROZEN — see the repo README |
| **[dsh-click](https://github.com/PerryLink/dsh-click)** |  |
| **[dsh-clinic](https://github.com/PerryLink/dsh-clinic)** |  |
| **[dsh-codemod](https://github.com/PerryLink/dsh-codemod)** |  |
| **[dsh-community-bench](https://github.com/PerryLink/dsh-community-bench)** | 🧊 FROZEN — see the repo README |
| **[dsh-composer-history](https://github.com/PerryLink/dsh-composer-history)** |  |
| **[dsh-contract-stance](https://github.com/PerryLink/dsh-contract-stance)** |  |
| **[dsh-customs-doc-check](https://github.com/PerryLink/dsh-customs-doc-check)** |  |
| **[dsh-data-quality](https://github.com/PerryLink/dsh-data-quality)** | 🧊 FROZEN — see the repo README |
| **[dsh-defend](https://github.com/PerryLink/dsh-defend)** | 🧊 FROZEN — see the repo README |
| **[dsh-demurrage-ledger](https://github.com/PerryLink/dsh-demurrage-ledger)** |  |
| **[dsh-dida](https://github.com/PerryLink/dsh-dida)** |  |
| **[dsh-doublecheck](https://github.com/PerryLink/dsh-doublecheck)** |  |
| **[dsh-draw](https://github.com/PerryLink/dsh-draw)** | 🧊 FROZEN — see the repo README |
| **[dsh-drill-script-check](https://github.com/PerryLink/dsh-drill-script-check)** |  |
| **[dsh-eia-guide-check](https://github.com/PerryLink/dsh-eia-guide-check)** |  |
| **[dsh-emergency-plan](https://github.com/PerryLink/dsh-emergency-plan)** |  |
| **[dsh-essay-rubric-check](https://github.com/PerryLink/dsh-essay-rubric-check)** |  |
| **[dsh-evidence-check](https://github.com/PerryLink/dsh-evidence-check)** |  |
| **[dsh-export-ctl-check](https://github.com/PerryLink/dsh-export-ctl-check)** |  |
| **[dsh-fast](https://github.com/PerryLink/dsh-fast)** |  |
| **[dsh-fmea-table-check](https://github.com/PerryLink/dsh-fmea-table-check)** |  |
| **[dsh-forecast-penalty](https://github.com/PerryLink/dsh-forecast-penalty)** |  |
| **[dsh-fund-research](https://github.com/PerryLink/dsh-fund-research)** |  |
| **[dsh-github-bot](https://github.com/PerryLink/dsh-github-bot)** |  |
| **[dsh-gongwen-flow-check](https://github.com/PerryLink/dsh-gongwen-flow-check)** |  |
| **[dsh-gongwen-word-check](https://github.com/PerryLink/dsh-gongwen-word-check)** |  |
| **[dsh-guard-plan-qc](https://github.com/PerryLink/dsh-guard-plan-qc)** |  |
| **[dsh-hazchem-check](https://github.com/PerryLink/dsh-hazchem-check)** |  |
| **[dsh-hazplan-check](https://github.com/PerryLink/dsh-hazplan-check)** |  |
| **[dsh-hidden-risk-map](https://github.com/PerryLink/dsh-hidden-risk-map)** |  |
| **[dsh-hs-classify](https://github.com/PerryLink/dsh-hs-classify)** |  |
| **[dsh-icd-rule-check](https://github.com/PerryLink/dsh-icd-rule-check)** |  |
| **[dsh-industry-research](https://github.com/PerryLink/dsh-industry-research)** |  |
| **[dsh-lawcite-adapter](https://github.com/PerryLink/dsh-lawcite-adapter)** |  |
| **[dsh-laya](https://github.com/PerryLink/dsh-laya)** |  |
| **[dsh-lc-doc-check](https://github.com/PerryLink/dsh-lc-doc-check)** |  |
| **[dsh-learning-gap-check](https://github.com/PerryLink/dsh-learning-gap-check)** |  |
| **[dsh-library](https://github.com/PerryLink/dsh-library)** |  |
| **[dsh-local-ai](https://github.com/PerryLink/dsh-local-ai)** |  |
| **[dsh-lsp-actions](https://github.com/PerryLink/dsh-lsp-actions)** |  |
| **[dsh-mask](https://github.com/PerryLink/dsh-mask)** |  |
| **[dsh-mcp-panel](https://github.com/PerryLink/dsh-mcp-panel)** |  |
| **[dsh-medrec-qc](https://github.com/PerryLink/dsh-medrec-qc)** |  |
| **[dsh-memento](https://github.com/PerryLink/dsh-memento)** | 🧊 FROZEN — see the repo README |
| **[dsh-nsfc-form-check](https://github.com/PerryLink/dsh-nsfc-form-check)** |  |
| **[dsh-nurse-record-check](https://github.com/PerryLink/dsh-nurse-record-check)** |  |
| **[dsh-observe](https://github.com/PerryLink/dsh-observe)** |  |
| **[dsh-origin-rvc-check](https://github.com/PerryLink/dsh-origin-rvc-check)** |  |
| **[dsh-ota-review-check](https://github.com/PerryLink/dsh-ota-review-check)** |  |
| **[dsh-output-styles](https://github.com/PerryLink/dsh-output-styles)** |  |
| **[dsh-paper-doc-adapter](https://github.com/PerryLink/dsh-paper-doc-adapter)** |  |
| **[dsh-param-repair](https://github.com/PerryLink/dsh-param-repair)** |  |
| **[dsh-permission-rules](https://github.com/PerryLink/dsh-permission-rules)** |  |
| **[dsh-permit-report-check](https://github.com/PerryLink/dsh-permit-report-check)** |  |
| **[dsh-phocinae](https://github.com/PerryLink/dsh-phocinae)** |  |
| **[dsh-phone-inbox](https://github.com/PerryLink/dsh-phone-inbox)** |  |
| **[dsh-pipeline-check](https://github.com/PerryLink/dsh-pipeline-check)** |  |
| **[dsh-pleading-draft](https://github.com/PerryLink/dsh-pleading-draft)** |  |
| **[dsh-policy-brief-draft](https://github.com/PerryLink/dsh-policy-brief-draft)** |  |
| **[dsh-power-loss-split](https://github.com/PerryLink/dsh-power-loss-split)** |  |
| **[dsh-power-ticket-check](https://github.com/PerryLink/dsh-power-ticket-check)** |  |
| **[dsh-ppap-check](https://github.com/PerryLink/dsh-ppap-check)** |  |
| **[dsh-primer](https://github.com/PerryLink/dsh-primer)** |  |
| **[dsh-protest-deadline](https://github.com/PerryLink/dsh-protest-deadline)** |  |
| **[dsh-railway-window](https://github.com/PerryLink/dsh-railway-window)** |  |
| **[dsh-reach](https://github.com/PerryLink/dsh-reach)** | 🧊 FROZEN — see the repo README |
| **[dsh-repair-order-qc](https://github.com/PerryLink/dsh-repair-order-qc)** |  |
| **[dsh-research-report](https://github.com/PerryLink/dsh-research-report)** |  |
| **[dsh-review-reply-check](https://github.com/PerryLink/dsh-review-reply-check)** |  |
| **[dsh-rulefile-check](https://github.com/PerryLink/dsh-rulefile-check)** |  |
| **[dsh-safety-brief-check](https://github.com/PerryLink/dsh-safety-brief-check)** |  |
| **[dsh-scaffold](https://github.com/PerryLink/dsh-scaffold)** |  |
| **[dsh-score](https://github.com/PerryLink/dsh-score)** | 🧊 FROZEN — see the repo README |
| **[dsh-security-pack](https://github.com/PerryLink/dsh-security-pack)** |  |
| **[dsh-session-pin](https://github.com/PerryLink/dsh-session-pin)** | 🚫 RETIRED — see the repo README |
| **[dsh-session-sync](https://github.com/PerryLink/dsh-session-sync)** |  |
| **[dsh-site-log-check](https://github.com/PerryLink/dsh-site-log-check)** |  |
| **[dsh-soe-decision-check](https://github.com/PerryLink/dsh-soe-decision-check)** |  |
| **[dsh-soilwater-check](https://github.com/PerryLink/dsh-soilwater-check)** |  |
| **[dsh-sop-sync-check](https://github.com/PerryLink/dsh-sop-sync-check)** |  |
| **[dsh-spc-gbt-adapter](https://github.com/PerryLink/dsh-spc-gbt-adapter)** |  |
| **[dsh-talk](https://github.com/PerryLink/dsh-talk)** |  |
| **[dsh-team-rooms](https://github.com/PerryLink/dsh-team-rooms)** | 🚫 RETIRED — see the repo README |
| **[dsh-tender-extract](https://github.com/PerryLink/dsh-tender-extract)** |  |
| **[dsh-tender-matrix](https://github.com/PerryLink/dsh-tender-matrix)** |  |
| **[dsh-test-drive](https://github.com/PerryLink/dsh-test-drive)** |  |
| **[dsh-warranty-calc](https://github.com/PerryLink/dsh-warranty-calc)** |  |

</details>

## License

[LICENSE](LICENSE) (Apache License 2.0) © 2026 dsh-pdf-table contributors. See also `NOTICE` and `THIRD-PARTY-NOTICES`.

<p align="center"><sub>Apache-2.0 · Community plugin, not affiliated with DeepSeek.</sub></p>
