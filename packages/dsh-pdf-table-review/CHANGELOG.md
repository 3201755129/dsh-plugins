# Changelog

## [Unreleased]

## [0.2.14] - 2026-12-25

### Changed

- Generalized the maintainer notes and validation description; removed environment-specific and identifying details. No runtime API change.
- Aligned the source distribution with the published 0.4.0-alpha.1-compatible package metadata.

## [0.2.12] - 2026-12-18 (local fork)

### Added

- Distribution: published as the scoped fork package `@3201755129/dsh-pdf-table-review` (not the upstream `dsh-pdf-table` package). The upstream v0.2.11 baseline and its attribution are kept in `NOTICE`.
- Ported the local annotation enhancement onto the upstream v0.2.11 TypeScript sources.
- New `pdf_annotations` tool: FreeText textbox texts/rects, Square boxes, Line arrows/lines, StrikeOut marks, page-space geometry and heuristic arrow tail->head links to textboxes/boxes/page text (AMBIGUOUS + alternate, unresolved + nearest hints). Arrow direction uses the raw ordered `/L` + `/LE` because pdfjs normalises `lineCoordinates`.
- `pdf_inspect` now returns `annotation_counts` and `annotated_pages` (annotation text is not counted as text-layer chars).
- `pdf_tables` now returns the actual rows to the model and includes the annotation layer by default (`textboxes`, `annotation_report`); the text-layer rows heuristic and `E_PDF_NO_TABLE` contract are unchanged.

### Changed

- `pdf-lib` is now also a runtime dependency (it reads the raw annotation dictionaries).
- Local fork keeps v0.2.11 `DSH_PDF_TABLE_INPUT_ROOTS` / `DSH_PDF_TABLE_MAX_PAGES`; the input-root restriction is opt-in when the env var is unset, preserving the previous fork's ability to read out-of-workspace aCRF files.
- Tests: add four synthetic annotation tests (`test/annotations.test.mjs`), expect four tool names, and create the `safe-path` re-anchoring fixture as a Windows junction so the aggregate check does not require SeCreateSymbolicLinkPrivilege.

## [0.2.11] - 2026-12-15

### Fixed

- Security, correctness, documentation, and DSH 0.3.x compatibility fixes from the 2026-12-14 audit; peer dependencies and docs aligned to the 0.3 line.

## [0.2.10] - 2026-12-15

### Fixed

- Security, correctness, documentation, and DSH 0.3.x compatibility fixes from the 2026-12-14 audit; peer dependencies and docs aligned to the 0.3 line.

## [0.2.9] - 2026-12-13

### Changed

- Docs: the five-language README hero is now a **real tool-result-card screenshot** instead of an illustrative banner — `docs/assets/dsh-pdf-table-tool-card-2026-12-13.png`, captured with Playwright from the live DeepSeek Harness `dsh-v0.3.0-rc.1` Web UI rendering a fixture session whose tool results are this plugin's genuine `pdf_inspect` / `pdf_tables` / `pdf_to_csv` output on the shipped `samples/quickstart/input/table-demo.pdf` (1 page / 138 text chars; 3-row × 4-column table; 3-row / 71-byte quoted CSV with sha256 c5826d3772fb…). `capture.json` is now present with `real: true` for the hero capture, together with the session fixture, generation command, selectors, assertions and sha256, and `screenshots.json` records the same entry. README version lines (zh / en / es / pt / hi) synced to 0.2.9 (they previously read 0.2.7 / 0.2.1). Generated banner/flow/demo images stay in docs/assets. No code/API change.

## [0.2.8] - 2026-12-13

### Changed

- Docs structure: added the canonical PerryLink family table where missing, made relative image URLs absolute (raw.githubusercontent.com), and added a compatibility section where absent. No code/API change.

## [0.2.7] - 2026-12-13

### Changed

- Image assets are now labelled as **Illustrative mockup** (frames rendered from real command output, not screenshots): README captions/alt text were corrected, and `capture.json`/`screenshots.json` record the illustrative flag. No code/API change.

## [0.2.6] - 2026-12-13

### Changed

- README language filenames switched from `README.<lang>.md` to `README-<lang>.md` so the npm package page selects `README.md` (npm takes the alphabetically last `README*` file). Five-language switch links, `package.json#files`, and packaging checks were updated accordingly. No code/API change.

## [0.2.5] - 2026-12-12

- Compatibility: verify against DeepSeek Harness 0.3.0-rc.1 and refresh the five-language README verification stamps; declared ranges are aligned to 0.3.0-rc.1 (engines.dsh/peers only gain >=0.3.0-0 <0.4.0-0 where the previous range did not already admit it).

## [0.2.4] - 2026-12-12

- Compatibility: verify against DeepSeek Harness 0.3.0-alpha.1 and refresh the five-language README verification stamps; declared ranges are aligned to 0.3.0-alpha.1 (engines.dsh/peers only gain >=0.3.0-0 <0.4.0-0 where the previous range did not already admit it).

## [0.2.3] - 2026-12-05

- Compatibility: declare DeepSeek Harness 0.2.3-alpha.4 support (>=0.2.3-0 <0.3.0-0 in engines.dsh and every @deepseek-ai/dsh-* peer range) and refresh README verification stamps.

## [0.2.2] - 2026-11-22

### Changed

- Marketplace display metadata: icon, localized title/description, author.

## [0.2.1] - 2026-11-22

- Compatibility: declare DeepSeek Harness 0.2.3-alpha.1 support (>=0.2.3-0 <0.3.0-0 in engines.dsh and every @deepseek-ai/dsh-* peer range) and refresh README verification stamps.

## [0.2.0] — 2026-11-13

### Breaking

- **Tool names no longer contain a dot.** The three tools are now `pdf_inspect`, `pdf_tables` and `pdf_to_csv`. Providers validate `tools[].name` against `^[a-zA-Z0-9_-]+$`; the old dotted names invalidated the whole `tools` array, so the plugin registered but every request carrying its tools was rejected with `Invalid 'tools[N].name'`. Minor bump because tool names are part of the 0.1.0 compatibility promise — update prompts, saved calls and permission rules that still use the old dotted names.
- `test/tool-name-wire.test.mjs` pins the wire pattern so a new tool cannot reintroduce a dot or drop the `pdf_` namespace.
- Earlier changelog entries use the new spelling, so a repository-wide search no longer finds dotted tool names.

## [0.1.0] — 2026-11-03

### Stable

- First non-alpha release: tool names and the CLI surface are covered by a
  compatibility promise (breaking changes require a minor bump).
- Ships a quickstart sample, a one-line prompt, a permission block and real captures.

## 0.1.0-alpha.1 — 2026-11-02

- First public alpha of `dsh-pdf-table`.
- `pdf_inspect`: page count, text characters per page, text-layer presence; scanned PDFs raise `E_PDF_NO_TEXT_LAYER`.
- `pdf_tables`: y-row clustering and x-gap column clustering; optional 1-based `pages`.
- `pdf_to_csv`: RFC 4180 quoting, `safeExportPath` under `$DSH_HOME/dsh-pdf-table/exports/`, returns path + sha256.
- Synthetic quickstart PDF (3×4 table + prose), golden result and real terminal screenshot.
- No OCR by design; image-only PDFs must be OCR'd first.
