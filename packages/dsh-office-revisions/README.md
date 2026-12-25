# @3201755129/dsh-office-revisions

DSH Host 插件：给 `.docx` / `.xlsx` 增加**默认的修订痕迹感知读取**，不改动内置 `office-kit` 与 `document_*` 工具。

## 安装

需要 DSH Desktop 0.3.x（已在 `0.3.0-rc.4` / Windows x64 加载验证）。从 [GitHub Release](https://github.com/3201755129/dsh-plugins/releases/latest) 下载 `dsh-office-revisions-0.1.0.tgz`，在 DSH 的 **Plugins** 页面选择该 tarball 安装；或让助手调用 `plugin_manager` 的 `install_bundle`，目标为该 tarball 的路径或 URL。

安装后，工具 `office_revisions` 会在新的会话中出现在工具表里，系统提示也会要求读取 `.docx` / `.xlsx` 时默认先调用它。它依赖 DSH Desktop 自带的 Python（含 `python-docx`、`openpyxl`、`lxml`）；非 Desktop 的 DSH 需要 Python 3.10+ 与这两个库，或设置 `DSH_OFFICE_REVISIONS_PYTHON` 指向可用解释器。

## 提供的能力

| 文件 | 读取的修订信号 | 输出 |
|---|---|---|
| Word `.docx` | 审阅模式修订：`w:ins` 插入、`w:del` 删除（`w:delText`）、`w:moveTo` / `w:moveFrom`、`w:rPrChange` / `w:pPrChange` / 表格/单元格修订元素、`cellIns`/`cellDel`/`cellMerge`；作者、日期、id。显式非黑字体颜色（红字优先标出）。 | 带内联标记的段落文本（`⟦新增〔作者 日期〕：…⟧` / `⟦删除〔…〕：…⟧` / `⟦格式修订〔…〕⟧` / `⟦红字#FF0000：…⟧`）+ 修订记录清单 + 字体颜色 run 清单 |
| Excel `.xlsx` | 字体删除线（整格 `font.strike`、富文本 `TextBlock.font.strike` 的局部片段）；显式非黑字体颜色（RGB / 非默认 theme / indexed；红字单独统计与标注） | 按工作表列出每个被标记单元格：坐标、原值、strike、字体颜色、信号、内联标记文本（富文本给出被标记 run） |

Word 的“修订痕迹”严格按用户口径分两类并列呈现：（1）审阅模式 Track Changes 元数据；（2）显式字体颜色（红色为主要信号）。Excel 同理：删除线 + 字体颜色。字体颜色只表示“可能为修订标记”，不单凭颜色断言业务含义。

## 工具：`office_revisions`

- 参数：`path`（必填；绝对路径或相对当前会话工作目录）、`sheets`（可选，xlsx 的工作表名数组；默认所有 sheet）。
- 返回给模型的是完整可读报告；工具说明与 `systemPrompt.section`（name `local-document-revision-readers`，order 950）都要求读取 `.docx`/`.xlsx` 时默认先调用本工具。
- 只读；不修改原文件。
- 原生支持 `.docx` / `.xlsx`。旧二进制 `.doc` / `.xls` 未覆盖：请先另存为 `.docx` / `.xlsx`。
- 字体颜色：RGB 用 `#RRGGBB`；`theme` / `indexed` 颜色按原样列出（主题色需 Excel 主题解析才能等于具体 RGB，这里不做）；默认黑色（theme 1, tint 0）与 auto 不计为彩色。
- “红色”按 RGB 色值判定为 red-dominant（R≥100 且 R≥1.5×G、R≥1.5×B），覆盖 `FF0000` 与常见深红 `C00000`。
- Word 的格式修订（如 `w:rPrChange`）没有“被删文字”这种包裹；`text` 为空是正常现象，其信息在标记、`author`/`date`、`paragraph` 中。

## 为什么不能只靠现有读法

- `python-docx` 的 `paragraph.text` 只拼接段落直属 `w:r` 的 `w:t`，**不进入 `w:ins`/`w:del`**；实测 `w:ins` 的新增文字和 `w:del` 的 `w:delText` 全部丢失。
- LibreOffice → txt 会把新增、删除文字混在普通正文中，没有作者/日期/增删身份；→ CSV 完全无样式；→ PDF 若只取文本层只剩颜色，删除线/下划线是绘制路径；只有渲染成图片才肉眼可见，不能结构化。
- `openpyxl` values-only 只看到单元格值；`Font.strike` / `Font.color` 需显式读；富文本局部删除线需要 `rich_text=True` 并逐个 `TextBlock` 读 `font`。

## 验证

合成夹具（`scripts/make_revision_samples.py`）：`tracked_changes.docx`（1 个 `w:ins`、2 个 `w:del`、1 个 `w:rPrChange`、1 个红字 run）与 `strikethrough.xlsx`（整格删除线 + 红字、仅红字、富文本局部删除线、富文本局部红字）。本插件可全部检出并标出作者/日期、坐标与 run 级信息。

## 实现位置

- `index.js`：插件入口、`office_revisions` 工具定义、system prompt 段。
- `lib/tool-kit.js`：零依赖的 `defineTool` 兼容层（沿用 clinical-sas 的做法）。
- `lib/office-revisions.js`：定位 DSH 自带 Python 并 `execFile` 调用脚本。
- `py/office_revisions.py`：`lxml`（docx）+ `openpyxl`（xlsx）提取；stdout 输出一个 UTF-8 JSON。
- `icon.svg` / `locale/*.json`：插件管理器显示元数据（原创图标）。

回滚：用插件管理器禁用或移除 `@3201755129/dsh-office-revisions`。该插件不修改任何其它插件或 profile 文件（由 `plugin_manager` 写入）。

## 许可证

MIT。
