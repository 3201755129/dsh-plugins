# DSH 自研插件

本仓库维护五个用于 DeepSeek Harness（DSH）的插件源码。发布包通过 GitHub Release 的 `.tgz` 附件分发；包名中的 `@3201755129` 是插件 manifest 的 scope，不表示发布到 npm registry。

## 版本（2026-12-25）

| 目录 | 包名 | 版本 | Release 附件 |
|---|---|---|---:|
| `packages/dsh-clinical-sas` | `@3201755129/dsh-clinical-sas` | 1.0.2 | `dsh-clinical-sas-1.0.2.tgz` |
| `packages/dsh-office-revisions` | `@3201755129/dsh-office-revisions` | 0.1.2 | `dsh-office-revisions-0.1.2.tgz` |
| `packages/dsh-project-assistant` | `@3201755129/dsh-project-assistant` | 0.1.2 | `dsh-project-assistant-0.1.2.tgz` |
| `packages/dsh-shell-killer` | `@3201755129/dsh-shell-killer` | 0.1.16 | `dsh-shell-killer-0.1.16.tgz` |
| `packages/dsh-pdf-table-review` | `@3201755129/dsh-pdf-table-review` | 0.2.14 | `dsh-pdf-table-review-0.2.14.tgz` |

上述版本均适配 DSH Desktop `0.4.0-alpha.1`。`dsh-workspace-acl-allow` 是第三方包，不属于本仓库。

## 插件简介

### `dsh-clinical-sas` — 临床 SAS 工具箱

- `sas_run`：批处理运行 SAS，等待退出并返回真实退出码、ERROR/WARNING 统计与日志路径。
- `pv_compare`：按观测数 → 业务键/排序 → 逐值的三层顺序比较数据集。
- `project_init`：初始化项目脚本、规则与工作清单模板，不覆盖已有文件。
- 附带 `sas-analyst`、`pv-compare` 两个技能。

### `dsh-office-revisions` — Office 修订痕迹读取

- 读取 `.docx` 的修订、批注相关内容和显式字体颜色。
- 读取 `.xlsx` 的整格/富文本删除线与显式字体颜色。
- 只读，不修改原文件；不原生支持旧 `.doc` / `.xls`。

### `dsh-project-assistant` — 项目助理

提供项目级记忆、交接摘要、SOP 草案与待审提案。只有经人类批准的提案才写入项目权威文件；默认 strict，不自动调用模型。它不是 OS 级隔离，也不是完整 DLP。

### `dsh-shell-killer` — TFL Shell 注释增强

- `shell_killer_inspect` 只读检查 TFL Shell 的 table/listing/figure 结构。
- `shell_killer_annotate` 生成带绿色斜体 SAS 宏注释的新副本，不覆盖原稿。
- 仅支持 `.docx`；复杂图形与可选列需人工复核。
- 程序模板库不包含在本仓库或发布包中。

### `dsh-pdf-table-review` — PDF 表格与审阅注释

基于 PerryLink `dsh-pdf-table@0.2.11` 的增强 fork（Apache-2.0）。

- `pdf_inspect`、`pdf_tables`、`pdf_to_csv`：读取文本层与表格、导出 CSV；不做 OCR。
- `pdf_annotations`：读取 FreeText、Square、Line、StrikeOut 等审阅注释，报告坐标、箭头方向及启发式关联结果。
- 注释关联是启发式的，需人工复核。源码位于 `src/`，测试位于 `test/`，发布包只带编译后的 `lib/`、文档和合成样例。

## 安装

从 [GitHub Releases](https://github.com/3201755129/dsh-plugins/releases) 下载对应版本的 `.tgz`，在 DSH 的 Plugins 页面选择该文件，或让 DSH 的 `plugin_manager` 安装本地 tarball。安装后确认 bundle 已启用，再新建会话使用新工具。

也可从本仓库源码重新打包：

```sh
npm pack --ignore-scripts --pack-destination ../../dist
```

`dsh-pdf-table-review` 修改 TypeScript 后先运行其构建；测试应在隔离/合成夹具上运行，不应把真实研究文件写入仓库。

## 源码与许可

- 前四个包为 MIT；`dsh-pdf-table-review` 为 Apache-2.0，保留上游 `LICENSE`、`NOTICE` 与 `THIRD-PARTY-NOTICES` 并注明修改。
- 五个包均为独立目录，版本与依赖要求见各自 `package.json`。`engines.dsh` 按实测版本设置，不为未验证的 DSH 版本自动放开。
- 本仓库不包含真实患者数据、申办方资料、项目编号、真实研究文件或本地机器路径。测试与示例使用合成夹具；不要提交真实文档或其派生内容。

`dsh-pdf-table-review` 的维护约定见 [MAINTAINING.md](packages/dsh-pdf-table-review/MAINTAINING.md)，其中只保留通用构建、验证和兼容性说明。
