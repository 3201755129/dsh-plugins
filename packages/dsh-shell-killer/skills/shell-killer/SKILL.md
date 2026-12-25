---
name: shell-killer
description: 对临床 TFL Shell 的 .docx 做只读检查、生成带绿色斜体 SAS 宏注释的新副本并核对结果时使用。覆盖表/列表/图的行数、图的可选 K_F_* 列复核、审计报告和禁止覆盖原稿。
---

# Shell Killer：为 TFL Shell 增加宏注释

## 流程

1. 先用 `shell_killer_inspect` 只读检查一个 shell。看 `summary` 和 `issues`；数量明显不合理、出现 error，先停下来查清，不要直接生成。
2. **纵标目对齐（必须问，不得默认）**：若 inspect 返回 `labelAlignment.specified=false` / `needsUserConfirmation`（或报告 JSON 的 `label_alignment.unspecified_items` 非空），先问用户选 **左对齐** 还是 **居中对齐**。用户确认后把 `label_alignment="left"` 或 `"center"` 传给 inspect/annotate（或写在 spec 顶层 `"label_alignment"`）。左对齐 = 每个 `COLn` 标签前加 `$R'\ql '`（在单引号 `%let` 中按 SAS 规则写作 `$R''\ql ''`，宏展开后的标签值就是 `$R'\ql '`）；居中对齐 = 不加对齐控制符。**未指定时 annotate 会拒绝生成**，这是有意行为，不要用“居中”或旧行为绕过。按 TFL 混合对齐可用 `label_alignment_by`（键为标题或 1-based 序号）。
3. 对报告中的 `figure_spec_inferred` / `figure_needs_review`，按 shell 实际图形复核可选的图列。`K_F_X`、`K_F_Y` 总是存在；字符轴才有 `K_F_XC`/`K_F_YC`，带误差线/区间的 highlow 折线图才有 `K_F_L`（低值）/`K_F_H`（高值），分面才有 `K_F_G`/`K_F_GN`，同图多系列才有 `K_F_S`/`K_F_SN`，有逐点文字标记或图下人数标记才有 `K_F_M1…`。不要默认所有图都加 S、G、L/H 或 M。
4. 需要修正图列时，用 JSON 的 `figures` 段按图标题覆盖：`series`、`facet`、`x_char`、`y_char`、`highlow`、`marker_count` 以及对应的 `*_description`（下界/上界用 `low_description`、`high_description`）。保存到文件后用 `spec` 参数重跑。
5. 用 `shell_killer_annotate` 生成到新路径，同时传第 2 步确认的 `label_alignment`。默认在原文件旁加 `_annotated.docx` 和 `.audit.json`，不覆盖源文件。
6. 报告 `validation.ok` 为 true 才表示结构校验通过。仍要用 Word 打开检查视觉结果，并核查 `figure_spec_inferred`、`unhandled_macro_char` 等警告。

## 已确认的输出口径

- 绿色 `#00B050`、斜体、10 pt 宋体；只在原稿副本新增独立段落。
- 表 4 行（无 `K_TFL_BY`），列表 5 行，图 4 行（无 `K_TFL_LABEL`）。
- 行尾注释：表/列表不带；图在 `k_tfl_cols` 行尾带，说明每个变量对应图上的信息。
- highlow 折线图的 `K_F_L`/`K_F_H` 排在 `K_F_Y`/`K_F_YC` 后，分别说明为纵坐标下界值（low）/上界值（high）；`K_F_M1` 等标记说明必须按图上的真实文字写（例如图下人数写 `No. of Patients`），不能机械写成“数据点数值标签”。
- `k_tfl_note` 只含缩写/注释脚注，不含“来源”和“编程注释”。绿色块仍放在整块最后（包括编程注释之后）。
- “参照表/参考表”占位也加块：标题和脚注用本块自己的，列结构沿用被引用表；单格表里的参照占位同样处理。
- 标题只有含半角逗号/分号时才整体包两层 `%nrstr()`；普通标题不包。脚注/表头的字面 `%` 改为 `${unicode 25}`，半角逗号/分号按已确认规则加 `%nrstr()`；换行后续行加 `$R'\par '` 前缀。
- 图的 `K_F_*` 列选择属于复核项，不要声称未验证的图规格是确定结果。
- 列表 `K_TFL_BY`：`筛选号` → [项目类列] → [事件术语或过敏原] → [CRF 项目] → 所有日期/时间列（原表列序，排除出生日期与时长）→ 有访视时访视变量。日期/时间列包含 `(日)` 精度后缀（如 `研究结束日期(日)`、`检查日期(日)`、`确诊时间(日)`）和说明性后缀（如 `严重不良事件发生日期(日)（达到SAE标准的时间）`）；`用药时间(天)`、`用药暴露时间 (天)` 等时长不算日期。
- **项目类列（0.1.15）**：纵标目为 `项目`、`检查项`、`检查项目`、`部位`、`指标`、`检测项`、`检测项目` 等短标签时，把它放在 `筛选号` 后（如 `筛选号 项目 采样日期(日) AVISITN`、`筛选号 检查项目 检查日期(日) AVISITN`）。`伴发事件主要疗效指标处理策略` 这类描述性长标签不是项目列。
- **日期在访视前（0.1.15）**：有访视列的列表，将日期/时间列放在访视变量之前（`--DTC/--STDTC/--ENDTC` 在访视号前）。有项目类列的检验/检查列表用 `AVISITN`；其余访视列表保留 `VISITNUM`。
- 事件类列表（SDTM AE/CE/CM/MH/PR）在 `筛选号` 后加解码后的术语列：有 `PT`（AE/CE/MH/PR）或 `PN`（CM）等 `--DECOD` 列就用它，没有就退回 `--TERM` 报告术语列（如 `疾病名称`、`不良事件名称`、`药物通用名`、`治疗名称`、`手术名称`）；`DS` 不做这一追加。示例：AE `筛选号 PT 开始时间(日) 结束时间(日)`；无 PT 的 MH `筛选号 疾病名称 确诊时间(日)`。
- 过敏史列表在 `筛选号` 后追加 `过敏原`（英文 `Allergy History`）。

## 边界

- 原稿不能被覆盖；不要用整份另存覆盖原稿来“修正”输出。
- 其他宏元字符（`&`、`"`、`'`）先看报告是否提示 `unhandled_macro_char`，不要自行改写或删字。
- 大型 shell 的检查结果只读摘要；完整 JSON 在工具返回的 `reportPath` 或 `auditReport`。
