<div align="center">

<img src="https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/dsh-pdf-table-tool-card-2026-12-13.png" width="100%" alt="dsh-pdf-table 真实工具结果卡片：DeepSeek Harness Web UI 中 pdf_tables 工具调用展开后的输入参数与真实输出报告">

<sub>真实截图（2026-12-13，DSH <code>dsh-v0.3.0-rc.1</code>）：Web UI 对 <code>pdf_tables</code> 工具结果的真实渲染，同一轮还有 <code>pdf_inspect</code> 与 <code>pdf_to_csv</code> 两次真实调用——输入为样例 PDF 绝对路径，展开的卡片显示工具真实输出「PDF tables: 1 page(s), 3 table row(s)」；最终摘要给出真实的 3 行 × 4 列表格（表头 Region | Q1 "units" | Q2 | Q3，数据行 North 120/135/150 与 South, East 90/110/130）以及 CSV 回执（3 行、71 字节、sha256 <code>c5826d3772fb…</code>）。会话由真实工具输出构造成 fixture，再交给宿主读取与渲染，非示意图。</sub>

# dsh-pdf-table-review（dsh-pdf-table 的审阅注释增强 fork）

> **Fork notice**：本包是 `@3201755129/dsh-pdf-table-review`，不是上游 `dsh-pdf-table`。它基于 PerryLink 的 `dsh-pdf-table@0.2.11`（Apache-2.0），增加了 PDF 审阅注释读取能力并独立发布；版本号与上游各自独立。上游项目：<https://github.com/PerryLink/dsh-pdf-table>。本 fork 与上游、DeepSeek 官方均无隶属或背书关系；本 fork 的问题请反馈到本包维护渠道，不要只发到上游。

**把带文本层的 PDF 里的表格还原成行列，导出成能直接核对的 CSV。**

面向 DeepSeek Harness 的纯本地 PDF 表格抽取工具：`pdf_inspect` 看有没有文本层，`pdf_tables` 按坐标还原行列，`pdf_to_csv` 落成带引号转义的 CSV——不联网、不调用模型、不上传；扫描件不做 OCR。

> **本 fork 0.2.14（基于上游 v0.2.11，2026-12-18）— 审阅注释增强**
>
> 本目录把原先基于 `dsh-pdf-table@0.2.2` 的本地增强移植到了上游 `v0.2.11` 的 TypeScript 源码（`src/` → `pnpm run build` → `lib/`）。相对上游 v0.2.11：
> - 新增 `pdf_annotations` 工具：读取 FreeText 文本框、Square 框、Line 箭头/线、StrikeOut；坐标统一为页面 pt、左上原点、y 向下；箭头按原始有序 `/L` 与 `/LE` 定 head/tail，并关联最近 textbox / box / 页面文本（几何启发式；AMBIGUOUS 与 unresolved 明确标注，附 hint）。
> - `pdf_inspect` 增加 `annotation_counts` 与 `annotated_pages`；注释文本**不计入** `total_chars`（text-layer chars）。
> - `pdf_tables` 的模型侧 render 现在**真正返回 rows**，并默认附带注释层（`textboxes`、`annotation_report`）；`rows` 仍只来自原文本层启发式，不把注释硬并入行。
> - `pdf_to_csv` 行为不变（只导出文本层行）；需要注释文字用 `pdf_tables` 或 `pdf_annotations`。
> - 输入根安全校验按上游 v0.2.11 算法保留为**可选**：设置 `DSH_PDF_TABLE_INPUT_ROOTS` 时强制 realpath 包含检查；未设置时本 fork 不限输入（与旧版 0.2.2 行为一致，便于直接读 D:\ 项目 aCRF）。页数上限 `DSH_PDF_TABLE_MAX_PAGES`（默认 1000）照常生效。
> - 上方截图与正文中的“三个工具”描述是上游 v0.2.11 的历史资料；本 fork 共四个工具：`pdf_inspect`、`pdf_tables`、`pdf_to_csv`、`pdf_annotations`。

上游基线最近一次核验：DeepSeek Harness `dsh-v0.3.0-rc.1`（2026-12-12）。本 fork 在 DeepSeek Harness `0.3.0-rc.4` / Windows x64 上通过 40 项测试与 10 项发布门禁（2026-12-22）。

[安装](#三步上手) · [配置](#配置) · [FAQ](#faq) · [简体中文](README.md) · [English](README-en.md) · [Español](README-es.md) · [Português](README-pt.md) · [हिन्दी](README-hi.md)

[![License](https://img.shields.io/badge/license-Apache--2.0-3366CC?style=flat-square&labelColor=2B3245)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.3.x-4B67B4?style=flat-square&labelColor=2B3245)](#兼容性)
[![Node](https://img.shields.io/badge/node-%3E%3D24.9.0%20%3C25-339933?style=flat-square&labelColor=2B3245)](#兼容性)

```sh
# 先从 GitHub Release 下载 dsh-pdf-table-review-0.2.14.tgz
dsh plugin --profile <profile> add ./dsh-pdf-table-review-0.2.14.tgz
```

</div>

<sub>社区插件，与 DeepSeek 官方无关。本包是 <https://github.com/PerryLink/dsh-pdf-table> 的独立 fork（Apache-2.0）；上游仓库仍是 <https://github.com/PerryLink/dsh-pdf-table>。</sub>

<sub>状态：alpha / 公开合成 / partial / not counted / 非 GA——不含客户数据、客户证据，也不作生产可用声明。</sub>

## 它是什么

一句话：读本地 PDF 的**文本层**，按文本项坐标把表格还原成行和列，再导出成 RFC 4180 带引号转义的 CSV。它不做 OCR、不做版面分析、不还原字体颜色边框，也不会替你核对金额和单位——它只负责把「同一页上按行列排布的文字」变成「一张能被别人复核的 CSV」。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/dsh-pdf-table-flow-v5-dark.svg">
  <img src="https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/dsh-pdf-table-flow-v5-light.svg" width="100%" alt="dsh-pdf-table 结构图（R0/R1 双区边界 + 坐标场）：R0 只读区里 report.pdf 的文本项按 y≤3pt 成行、x 间隔>6pt 分格、列起点按 18pt 容差聚成 C1–C4，短行补空串，只含一个文本块的行按正文丢弃，得到 rows[y][x] 3×4；toCsv() 做 RFC 4180 引号转义，文本越过 R1 写边界，经 safeExportPath（文件名白名单 + realpath 复核）落到 $DSH_HOME/dsh-pdf-table/exports/ 并返回 sha256 回执">
</picture>

- **适合**：由 Word / Excel / 报表工具导出的、带真实文本层的 PDF；一页一张表，或各页列结构一致的表；需要把表格落到 CSV 再做核对、入库或留档的场景。
- **不适合**：扫描件、拍照件、纯图片 PDF（没有文本层）；合并单元格、跨页跨行单元格、旋转页面、双栏/多栏正文混排；需要还原字体、颜色、边框或公式的版式分析；替代人工核对金额/单位。

```text
report.pdf ──pdf_inspect──▶ pages · chars_per_page · has_text_layer      （R0 只读）
           ──pdf_tables──▶  rows[y][x]：y 差 ≤3pt 成行，x 间隔 >6pt 分格   （R0 只读）
           ──pdf_to_csv──▶  exports/*.csv + sha256（RFC 4180 引号转义）    （R1 本地写）
```

三个工具构成一条本地流水线：没有 OCR、没有网络请求、没有模型调用，原 PDF 全程只读。

## 三步上手

1. **安装**（从 GitHub Release 下载 tarball）：

   ```sh
   # 下载 dsh-pdf-table-review-0.2.14.tgz 后
   dsh plugin --profile <profile> add ./dsh-pdf-table-review-0.2.14.tgz
   ```

   下载地址：[dsh-plugins 的 GitHub Release](https://github.com/3201755129/dsh-plugins/releases/latest)。也可以让助手用 `plugin_manager` 的 `install_bundle` 指向该 tarball 的路径或 URL。仓库里的 `lib/` 是已编译产物；tarball 安装直接使用它。若要改源码（`src/`），先在仓库内 `pnpm install --config.nodeLinker=hoisted && pnpm build`。

2. **最小配置**（没有任何 Config 键，挂载一行即可）：

   ```yaml
   - insert:
       - id: dsh-pdf-table
         name: @3201755129/dsh-pdf-table-review
   ```

3. **验证已生效**：

   ```sh
   dsh --profile <profile> --dump-config | grep dsh-pdf-table
   node samples/quickstart/run.mjs --check
   ```

   第二条命令在仓库内运行，输出 `quickstart ok` 即表示提取与 CSV 转义都正常。

**卸载**：`dsh plugin --profile <profile> remove @3201755129/dsh-pdf-table-review`（或从 profile patch 删掉该行）。

## 核心能力

工具名是稳定 API；工具说明保留英文以匹配运行时输出。

| 工具 | 用途 | 风险 |
|---|---|---|
| `pdf_inspect` | 页数、每页文本字符数、是否有文本层；无文本层报 `E_PDF_NO_TEXT_LAYER` | R0 |
| `pdf_tables` | 按 y 行聚类 + x 列间隔聚类提取表格，返回每页 `{ page, rows }` | R0 |
| `pdf_to_csv` | 把提取结果写成带引号转义的 CSV，返回路径与 sha256 | R1 本地写 |

- **文本层坐标聚类** —— 同一 y（≤3pt）的文本项成行，行内 x 间隔 >6pt 分格，全页列起点按 18pt 容差聚类；只有 1 个文本块的行按正文跳过。
- **两档风险面** —— `pdf_inspect` / `pdf_tables` 是 R0 只读；`pdf_to_csv` 是 R1 本地写，固定落在 `$DSH_HOME/dsh-pdf-table/exports/`。
- **导出路径受控** —— 文件名只允许 `[A-Za-z0-9._-]{1,120}`，`../`、目录分隔符与软链逃逸都会被拒（`E_PDF_PATH_INVALID` / `E_PDF_PATH_NOT_ALLOWED`）。
- **CSV 引号转义** —— 逗号、双引号、CR/LF 自动整体加引号，内部引号双写（RFC 4180）。
- **sha256 回执** —— `pdf_to_csv` 返回路径、`sha256`、行数、字节数与实际导出的页码，方便逐项核对。
- **报错带下一步** —— 12 个稳定 `E_PDF_*` 错误码，统一格式 `<一句人话>（E_PDF_XXX）｜下一步：<一个动作>`，见「错误码」。

### `pdf_tables` 的行列规则

1. 过滤空白文本项后，按 y 从大到小排序；y 差 ≤ 3pt 视为同一行。
2. 行内按 x 排序；相邻文本项 x 间隔 > 6pt 视为新单元格，否则合并。
3. 全页单元格的 x 起点按 18pt 容差聚类成列；短行用空字符串补齐。
4. 只有 1 个文本块的行视为正文，不当作表格行。

这是文本层启发式，不是版面分析引擎；边界见「已知限制」。阈值常量出处：*Observed from `src/core/pdf.ts:274-276`*

## 输入

- 格式：本地 `.pdf` 文件路径，文件必须带文本层（可用 `pdf_inspect` 先检查）。
- 大小：建议单文件 ≤ 50 MB（这是建议值，不是代码里的硬阈值）；默认页数上限 1000 页（可用 `DSH_PDF_TABLE_MAX_PAGES` 调整），`pages` 可按 1-based 页码只选需要的页。
- 来源：用户自己指定的 PDF；原文件只读，不会被修改。
- **不支持扫描件**：没有文本层的 PDF 会返回 `E_PDF_NO_TEXT_LAYER`，提示「这是扫描件，请先 OCR」。

## 输出

- `pdf_inspect`：`{ pages, chars_per_page, total_chars, has_text_layer, pages_without_text }`。
- `pdf_tables`：`{ tables: [{ page, rows: string[][] }], rows }`；同一 y 的文本项成行，x 间隔聚类成列，单元格首尾空白会被清理。
- `pdf_to_csv`：`{ path, sha256, rows, bytes, pages }`；文件写到 `$DSH_HOME/dsh-pdf-table/exports/`，默认文件名 `pdf-tables-<sha256 前 12 位>.csv`，原 PDF 不改。

## 示例

直接复制下面这句发给 agent：

> 把这个 PDF 里的表格提取成 CSV，保留原来的行列结构。

用自带样例复跑并核对金标：

```sh
node samples/quickstart/run.mjs --check
```

真实输出（截图见 [`docs/assets/quickstart.png`](docs/assets/quickstart.png)，原始日志见 [`docs/assets/quickstart.log`](docs/assets/quickstart.log)）：

![dsh-pdf-table quickstart illustrative terminal-output render](https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/dsh-pdf-table-demo.gif)

*同一段命令输出的示意动图版本（Illustrative mockup）。*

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

![dsh-pdf-table quickstart 真实运行输出](https://raw.githubusercontent.com/PerryLink/dsh-pdf-table/main/docs/assets/quickstart.png)

导出的 CSV 就是上面这份金标里的文本（`samples/quickstart/expected/result.json` 的 `csv.text` 字段）：

```csv
Region,"Q1 ""units""",Q2,Q3
North,120,135,150
"South, East",90,110,130
```

样例 PDF 是代码生成的最小合成文件：3 行 × 4 列 + 一段说明文字。表头 `Q1 "units"` 和数据 `South, East` 故意包含引号与逗号，用来同时验证 CSV 的两种转义；那段说明文字会被「只有 1 个文本块的行按正文跳过」的规则丢掉。金标由 `node samples/quickstart/run.mjs --json` 真实产生，不是手写。

调用示例（工具面）：

```sh
# 1) 看页数与文本层
#    工具面：pdf_inspect({ path: "/abs/path/report.pdf" })

# 2) 提取表格
#    工具面：pdf_tables({ path: "/abs/path/report.pdf", pages: [1] })

# 3) 导出 CSV
#    工具面：pdf_to_csv({ path: "/abs/path/report.pdf", filename: "report.csv" })
```

## 配置

本插件**没有 Config 键**——挂载后即全部可用，唯一能改的是 profile patch 里的那一行；所有可调项都在三个工具的调用参数上：

| 工具 | 参数 | 必填 | 含义 |
|---|---|---|---|
| `pdf_inspect` | `path` | 是 | 待检查 PDF 的绝对路径 |
| `pdf_tables` | `path` | 是 | 待提取 PDF 的绝对路径 |
| `pdf_tables` | `pages` | 否 | 1-based 页码数组；不传 = 全部页，传空数组或越界页码报 `E_PDF_PAGE_RANGE` |
| `pdf_to_csv` | `path` | 是 | 待导出 PDF 的绝对路径 |
| `pdf_to_csv` | `pages` | 否 | 同上 |
| `pdf_to_csv` | `filename` | 否 | 导出文件名，只允许 `[A-Za-z0-9._-]{1,120}`；默认 `pdf-tables-<sha256 前 12 位>.csv` |

本地写根目录：`$DSH_HOME/dsh-pdf-table`（导出到其下的 `exports/`）。测试可用 `DSH_PDF_TABLE_HOME` 覆盖；`DSH_HOME` 未设置时退回当前工作目录（`process.cwd()/dsh-pdf-table`）——出处 *Observed from `src/plugin/index.ts:9-14`*。输入 PDF 可用 `DSH_PDF_TABLE_INPUT_ROOTS`（按路径分隔符分隔）配置输入根，realpath 后必须在其内；**本 fork 未设置时不限制输入**（上游 v0.2.11 默认当前工作目录）。用 `DSH_PDF_TABLE_MAX_PAGES` 改页数上限（默认 1000）。

## FAQ

<details>
<summary>扫描件能用吗？</summary>

不能。本包只读 PDF 的文本层，**不做 OCR**。扫描件（图片型 PDF）会报 `E_PDF_NO_TEXT_LAYER`，请先用 OCR 工具生成带文本层的 PDF，再运行 `pdf_inspect` 确认 `total_chars > 0`。

</details>

<details>
<summary>表格列数对不上怎么办？</summary>

先跑 `node samples/quickstart/run.mjs --check` 排除环境问题。列边界靠文本项的 x 间隔聚类：如果单元格里有多段文字、列间距很小、或一页里有多张列结构不同的表，可能被合并或拆开。把 `pdf_tables` 的 `rows` 贴出来核对，必要时用 `pages` 只导出一页，或先用 `pdf_tables` 看单页结果再决定是否导出。

</details>

<details>
<summary>CSV 里的逗号和引号会坏吗？</summary>

不会。字段含逗号、双引号、CR/LF 时整体加双引号，内部双引号写成两个双引号（RFC 4180）。样例已覆盖 `South, East` 和 `Q1 "units"` 两种情况；注意本包同时会按 `'` 前缀中和 Excel 公式前缀。

</details>

<details>
<summary>会改我的 PDF 或上传数据吗？</summary>

不会。只读用户指定的 PDF；只在本地写 `$DSH_HOME/dsh-pdf-table/exports/`；不联网、不调用模型、不上传。原 PDF 的 sha256 只用于默认文件名，不会写回文件。

</details>

<details>
<summary>性能开销多大？</summary>

每次调用都会把 PDF 读进内存、用本地 pdfjs-dist 解析文本层，没有缓存；开销随页数和文本项数量增长。本包没有任何网络请求、模型调用或后台进程，所以「空闲时开销」是零。仓库内没有公开的耗时基准，不建议把 50 MB 当硬上限——按实际内存情况调小单文件或先用 `pages` 分页处理。

</details>

## 安全边界

- **原 PDF 只读。** `openPdf` 只读文件字节并计算 `sha256`，任何成功或失败路径都不会写回源文件。
- **写面只有一个目录。** `pdf_to_csv` 固定写 `$DSH_HOME/dsh-pdf-table/exports/`；文件名经白名单校验，路径解析后再用 `realpath` 复核，软链不能把写操作引出导出目录。
- **不联网、不调模型。** 解析全在进程内完成（pdfjs-dist `5.4.394`），没有 fetch、没有外部服务、没有模型调用。
- **失败关闭。** 无文本层、损坏、空文件、加密、页码越界、导出失败都抛稳定错误码并附带下一步动作，不会静默返回空表。
- **注册即 effect。** 四个工具在 `apply()` 里注册，停止或热重载即撤销。

## 权限与数据

读：用户指定的 PDF 文件（样例 `samples/quickstart/input/table-demo.pdf`）；不读其他目录。
写：`$DSH_HOME/dsh-pdf-table/exports/`（CSV 输出）；不改原 PDF。
联网：否。
外部系统：无。

`pdf_inspect`、`pdf_tables` 标 **R0**（只读）；`pdf_to_csv` 标 **R1**（本地写，只写 `$DSH_HOME/dsh-pdf-table` 下的 `exports/`）。可用 `DSH_PDF_TABLE_HOME` 覆盖本地写根目录（测试用），默认严格等于 `$DSH_HOME/dsh-pdf-table`。

## 错误码

| 错误码 | 何时出现 | 下一步 |
|---|---|---|
| `E_PDF_PATH_INVALID` | 路径为空、是目录、不可读，或导出文件名不安全 | 传存在的 `.pdf` 绝对路径；导出只传 `[A-Za-z0-9._-]` 文件名 |
| `E_PDF_NOT_FOUND` | 文件不存在 | 核对路径拼写与大小写 |
| `E_PDF_EMPTY` | 0 字节文件，或 PDF 页数为 0 | 换一个非空、未损坏的 PDF |
| `E_PDF_CORRUPT` | 截断、下载不完整、扩展名是 `.pdf` 但内容不是 | 用阅读器打开后「另存为」一份新 PDF 再重试 |
| `E_PDF_ENCRYPTED` | 有密码保护，读不到文本层 | 用拥有者密码导出无密码副本（本包不猜密码） |
| `E_PDF_NO_TEXT_LAYER` | 扫描件/图片型 PDF，没有可提取字符 | 先 OCR 出带文本层的 PDF，再运行 |
| `E_PDF_NO_TABLE` | 有文本层，但选中页面没有可还原的表格行 | 先用 `pdf_inspect` 核对页面和文本；纯正文 PDF 不支持，表格至少要有一行两个以上单元格 |
| `E_PDF_PAGE_LIMIT` | PDF 页数超过配置上限（默认 1000） | 拆分 PDF，或用 `DSH_PDF_TABLE_MAX_PAGES` 调高上限 |
| `E_PDF_INPUT_NOT_ALLOWED` | PDF 路径（realpath 后）不在允许的输入根内 | 把 PDF 放到允许目录，或用 `DSH_PDF_TABLE_INPUT_ROOTS` 配置输入根 |
| `E_PDF_PAGE_RANGE` | `pages` 为空、非正整数、越界，或单页页码非法 | 页码从 1 开始，按 `pdf_inspect` 返回的 `pages` 传入 |
| `E_PDF_PATH_NOT_ALLOWED` | 导出路径越过 `exports/`（含 realpath 后越界） | 只传文件名，不要带 `../`、目录分隔符或符号链接 |
| `E_PDF_EXPORT_FAILED` | 导出目录不可写、磁盘满等本地写失败 | 确认 `$DSH_HOME/dsh-pdf-table` 可写后重试 |

报错原文格式：`<一句人话>（E_PDF_XXX）｜下一步：<一个动作>`。逐条排查见 [TROUBLESHOOTING.md](TROUBLESHOOTING.md)。

## 验收证据

公开/合成 fixture 在 `samples/quickstart/`；`ACCEPTANCE.csv` 记录检查，除 quickstart 行外均为 `counted=false`。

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

*这是 fixture 支撑的验收行，不是客户运行；没有编造输出。*

## 已知限制

- **扫描件不支持**：只读文本层，不做 OCR；图片型 PDF 必须先 OCR。
- 只做坐标聚类：合并单元格、跨行单元格、旋转页面、竖排文本、多栏正文可能误判。
- 每页使用一套列边界：同一页多张列结构不同的表可能被并成一列集。
- 不做数值/单位/公式校验，不还原字体、颜色、边框。
- 导出 CSV 在对逗号、引号、换行做 RFC 4180 转义的同时，会对以 `=`、`+`、`-`、`@`、制表/回车/换行开头的公式形态文本加 `'` 前缀（普通数字保持不变）。
- 只在本机读写；不联网、不调用模型、不上传。
- 仅公开/合成样例；alpha/partial、not counted，不作 GA 或生产可用声明。

## 互操作性

- **只依赖 `tools` 服务**（`inject = ['tools']`）：profile 组合了 tools 服务才加载；不提供服务键，因此不存在服务键冲突。
- **工具名带 `pdf_` 前缀**：不占用内置工具的裸名；若另一个插件也注册 `pdf_*` 工具，那就是真实的同名冲突——装之前用 `dsh --profile <profile> --dump-config` 看一眼工具面。
- **无客户端半**：manifest 不声明 `dsh.client`（`scripts/lint.mjs` 里有 `!pkg.dsh?.client` 断言），不注册浏览器 slot，也不参与 UI 座位争抢。
- **无 HTTP 路由**：不注册 `webServer` 前缀，不监听端口。
- **patch 只插入自己**：`cordis.patch.yml` 只有一条 `insert`，不覆写内置行，也不改全局对象。

## 兼容性

| 维度 | 状态 |
|---|---|
| Harness | `dsh ^0.3.0-rc.4` |
| Node | `>=24.9.0 <25` |
| 平台 | 全平台；仅本地文件 |
| 数据 | 不联网、不调用模型、不上传 |

## 生态与质量

- [领域索引](https://perrylink.github.io/dsh-plugins/)（家族总览、按任务浏览与包版本）
- [上游 npm 包页](https://www.npmjs.com/package/dsh-pdf-table)（上游版本、下载量与依赖；本 fork 通过 GitHub Release 分发，不在 npm 上）
- [GitHub 仓库](https://github.com/PerryLink/dsh-pdf-table)（issues、Actions 与发布记录）
- 运行时依赖 [pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist) `5.4.394`（只做本地文本层解析，不发网络请求）

## 相关项目

- [dsh-ghg](https://github.com/PerryLink/dsh-ghg)（同样使用 pdfjs-dist 读 PDF 文本层）
- [dsh-pim-lint](https://github.com/PerryLink/dsh-pim-lint)（CSV 校验类工具）

## 开发

```sh
pnpm install --frozen-lockfile
pnpm build && pnpm lint && pnpm typecheck
node --test test/*.test.mjs
node scripts/gate.mjs
```

当前本地 fork 版本 `0.2.14`（上游基线 v0.2.11）。发布门禁：`node scripts/gate.mjs`（元数据 lint + 公开验收行全过）；`pnpm run check` 聚合 lint/typecheck/test/gate。Windows 无符号链接权限时 `safe-path` 的 symlink 测试可能因 EPERM 失败，需用有权限的环境或注明未通过原因。

| 路径 | 内容 |
|---|---|
| `src/core/pdf.ts` | pdfjs 加载、文本项提取、行列聚类、12 个稳定错误码 |
| `src/core/csv.ts` | RFC 4180 字段转义与 CSV 拼装 |
| `src/core/safe-path.ts` | 导出文件名白名单与目录逃逸校验 |
| `src/plugin/index.ts` | `resolveBaseDir`（`DSH_PDF_TABLE_HOME` / `DSH_HOME`）与 `apply` |
| `src/plugin/tools.ts` | `pdf_inspect` / `pdf_tables` / `pdf_to_csv` / `pdf_annotations` 四个工具面 |
| `test/*.test.mjs` | 32 项 `node --test`（CSV、PDF、路径、插件冒烟、quickstart） |
| `samples/quickstart/` | 合成 PDF、金标 `expected/result.json` 与复跑脚本 |
| `docs/assets/` | 配图与终端输出示意渲染（`quickstart.png` / `quickstart.log`） |

README 的 hero 已换成**真实工具结果截图** `docs/assets/dsh-pdf-table-tool-card-2026-12-13.png`：工具在 `samples/quickstart` 自带样例上的真实输出经 `make-session.mjs` 构造成宿主校验通过的 v4 会话 fixture，再由隔离 `DSH_HOME` 中的 DSH v0.3.0-rc.1 Web UI 渲染并用 Playwright 截图（2026-12-13；采集管线见 [`00-live/fleet-2026-12-13/assets/toolview-capture/README.md`](https://github.com/PerryLink/deepseek-community-hub/blob/main/00-live/fleet-2026-12-13/assets/toolview-capture/README.md)）。程序生成的旧 hero、流程图与演示图保留在 `docs/assets/` 供外链使用。

开头 hero 与「它是什么」里的结构图都由 [`scripts/gen-readme-assets.py`](scripts/gen-readme-assets.py) 程序化生成：hero 用 Pillow 画成 `docs/assets/dsh-pdf-table-hero-{zh,en}-{light,dark}.webp`（1440×576），结构图用手写 SVG 画成 `docs/assets/dsh-pdf-table-flow-v5-{light,dark}.svg`（1100×660，图内只放命令 token，五语共用）；可重复执行：`python scripts/gen-readme-assets.py`（缺字体即报错退出，文字放不进盒子也会中止）。`docs/assets/quickstart.png` 是真实运行截图，配合 `docs/assets/quickstart.log` 保留；旧的 `docs/assets/dsh-pdf-table-flow.svg` 与 `dsh-pdf-table-flow-{light,dark}.svg` 保留不删（避免外链 404），README 已改用 hero + flow-v5。

Topics：`dsh`、`dsh-plugin`、`deepseek-harness`、`deepseek`、`pdf`、`table`、`csv`、`pdfjs`、`perrylink`

## 家族与致谢

本项目是 [PerryLink](https://github.com/PerryLink) 维护的 DeepSeek Harness 插件家族成员（全部 Apache-2.0）。如果这个插件帮到了你，**给个 star**——它不解锁任何功能，但会让下一个人更容易找到它。

- [@PerryLink](https://github.com/PerryLink) —— 创建者与维护者：文本层坐标聚类、三个工具面、quickstart 金标样例与五语文档。

<details>
<summary>展开全部插件</summary>

| 插件 | 状态 |
|---|---|
| **[dsh-aqua-input-check](https://github.com/PerryLink/dsh-aqua-input-check)** |  |
| **[dsh-archive-check](https://github.com/PerryLink/dsh-archive-check)** |  |
| **[dsh-auto-review](https://github.com/PerryLink/dsh-auto-review)** |  |
| **[dsh-autotier](https://github.com/PerryLink/dsh-autotier)** | 🧊 已冻结 — 见仓库 README |
| **[dsh-background-agents](https://github.com/PerryLink/dsh-background-agents)** | 🚫 已退役 — 见仓库 README |
| **[dsh-bid-ca-precheck](https://github.com/PerryLink/dsh-bid-ca-precheck)** |  |
| **[dsh-bid-qual-check](https://github.com/PerryLink/dsh-bid-qual-check)** |  |
| **[dsh-budget](https://github.com/PerryLink/dsh-budget)** | 🧊 已冻结 — 见仓库 README |
| **[dsh-cert-mcp](https://github.com/PerryLink/dsh-cert-mcp)** | 🧊 已冻结 — 见仓库 README |
| **[dsh-check-pack](https://github.com/PerryLink/dsh-check-pack)** |  |
| **[dsh-checkpoint-rewind](https://github.com/PerryLink/dsh-checkpoint-rewind)** |  |
| **[dsh-claude-move](https://github.com/PerryLink/dsh-claude-move)** | 🧊 已冻结 — 见仓库 README |
| **[dsh-click](https://github.com/PerryLink/dsh-click)** |  |
| **[dsh-clinic](https://github.com/PerryLink/dsh-clinic)** |  |
| **[dsh-codemod](https://github.com/PerryLink/dsh-codemod)** |  |
| **[dsh-community-bench](https://github.com/PerryLink/dsh-community-bench)** | 🧊 已冻结 — 见仓库 README |
| **[dsh-composer-history](https://github.com/PerryLink/dsh-composer-history)** |  |
| **[dsh-contract-stance](https://github.com/PerryLink/dsh-contract-stance)** |  |
| **[dsh-customs-doc-check](https://github.com/PerryLink/dsh-customs-doc-check)** |  |
| **[dsh-data-quality](https://github.com/PerryLink/dsh-data-quality)** | 🧊 已冻结 — 见仓库 README |
| **[dsh-defend](https://github.com/PerryLink/dsh-defend)** | 🧊 已冻结 — 见仓库 README |
| **[dsh-demurrage-ledger](https://github.com/PerryLink/dsh-demurrage-ledger)** |  |
| **[dsh-dida](https://github.com/PerryLink/dsh-dida)** |  |
| **[dsh-doublecheck](https://github.com/PerryLink/dsh-doublecheck)** |  |
| **[dsh-draw](https://github.com/PerryLink/dsh-draw)** | 🧊 已冻结 — 见仓库 README |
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
| **[dsh-memento](https://github.com/PerryLink/dsh-memento)** | 🧊 已冻结 — 见仓库 README |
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
| **[dsh-reach](https://github.com/PerryLink/dsh-reach)** | 🧊 已冻结 — 见仓库 README |
| **[dsh-repair-order-qc](https://github.com/PerryLink/dsh-repair-order-qc)** |  |
| **[dsh-research-report](https://github.com/PerryLink/dsh-research-report)** |  |
| **[dsh-review-reply-check](https://github.com/PerryLink/dsh-review-reply-check)** |  |
| **[dsh-rulefile-check](https://github.com/PerryLink/dsh-rulefile-check)** |  |
| **[dsh-safety-brief-check](https://github.com/PerryLink/dsh-safety-brief-check)** |  |
| **[dsh-scaffold](https://github.com/PerryLink/dsh-scaffold)** |  |
| **[dsh-score](https://github.com/PerryLink/dsh-score)** | 🧊 已冻结 — 见仓库 README |
| **[dsh-security-pack](https://github.com/PerryLink/dsh-security-pack)** |  |
| **[dsh-session-pin](https://github.com/PerryLink/dsh-session-pin)** | 🚫 已退役 — 见仓库 README |
| **[dsh-session-sync](https://github.com/PerryLink/dsh-session-sync)** |  |
| **[dsh-site-log-check](https://github.com/PerryLink/dsh-site-log-check)** |  |
| **[dsh-soe-decision-check](https://github.com/PerryLink/dsh-soe-decision-check)** |  |
| **[dsh-soilwater-check](https://github.com/PerryLink/dsh-soilwater-check)** |  |
| **[dsh-sop-sync-check](https://github.com/PerryLink/dsh-sop-sync-check)** |  |
| **[dsh-spc-gbt-adapter](https://github.com/PerryLink/dsh-spc-gbt-adapter)** |  |
| **[dsh-talk](https://github.com/PerryLink/dsh-talk)** |  |
| **[dsh-team-rooms](https://github.com/PerryLink/dsh-team-rooms)** | 🚫 已退役 — 见仓库 README |
| **[dsh-tender-extract](https://github.com/PerryLink/dsh-tender-extract)** |  |
| **[dsh-tender-matrix](https://github.com/PerryLink/dsh-tender-matrix)** |  |
| **[dsh-test-drive](https://github.com/PerryLink/dsh-test-drive)** |  |
| **[dsh-warranty-calc](https://github.com/PerryLink/dsh-warranty-calc)** |  |

</details>

## License

[LICENSE](LICENSE)（Apache License 2.0）© 2026 dsh-pdf-table contributors。另见 `NOTICE`、`THIRD-PARTY-NOTICES`。

<p align="center"><sub>Apache-2.0 · 社区插件，与 DeepSeek 无关。</sub></p>
