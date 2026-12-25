# Maintaining dsh-pdf-table-review

This package is an independent, annotation-aware fork of PerryLink's `dsh-pdf-table`, based on the `v0.2.11` TypeScript sources. The fork is Apache-2.0 licensed; keep the upstream attribution and notices when redistributing.

## Source and build

- Edit TypeScript under `src/`; do not hand-edit generated `lib/`.
- Install dependencies from the checked-in lockfile, then run the package's typecheck, lint, tests and release gate.
- The published tarball contains the built `lib/`, runtime metadata, documentation and synthetic sample assets. Source maps, tests and development fixtures stay in the repository.
- Use a supported Node/DSH version from `package.json`. The plugin is a bundle and its runtime entry is defined by `exports`.

## Validation

- Automated tests use synthetic PDFs and generated annotation fixtures. They cover FreeText text boxes, Square boxes, Line arrows and StrikeOut marks.
- Regression checks compare normalized annotation types, counts, text extraction and arrow endpoint association with expected fixture output. Arrow direction is read from the raw ordered `/L` and `/LE` entries; relation hints are heuristic and subject to human review.
- Run the quickstart check and DSH tool smoke tests on the packaged artifact before release. A skipped or partially run check is not a pass.
- Test data must be synthetic or fully de-identified. Do not commit patient data, protocol or SAP text, study or sponsor identifiers, real clinical documents, screenshots, audit exports or derived logs.

## Release checklist

1. Run the package's full gate and inspect the packed file list (`npm pack --ignore-scripts`).
2. Confirm the version is consistent in `package.json`, release notes and the release tag.
3. Upload only the new tarball and release notes to the project's GitHub Release.
4. Install the exact tarball into DSH, verify the bundle is enabled, and exercise the public tools on the synthetic sample.
5. Remove temporary build, test and smoke-test outputs afterward.

## Updating upstream

Start from a clean checkout of the target upstream release, reapply the annotation additions in `src/`, rebuild and rerun all checks. Keep upstream changes unless this fork's documented behavior requires otherwise. The differences are limited to annotation reading/formatting, their tools, tests and documentation.

## Rollback

Install the previous verified tarball from the project's Releases page, or check out the corresponding source commit and rebuild it. Do not rely on mutable local paths or unpublished builds.
