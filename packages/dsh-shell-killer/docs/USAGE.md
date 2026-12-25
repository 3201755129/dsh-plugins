# Shell Killer 使用说明

`dsh-shell-killer` 是一个 DSH 插件，包含两个工具和一个 `shell-killer` 技能。注释引擎在包内 `python\shell_killer`，由 DSH Desktop 自带 Python runtime 执行，不需要单独安装 Python 包。

## 检查与生成

1. 先用 `shell_killer_inspect` 查看识别数量和待确认项。`summary` 给出 `table / listing / figure / total / errors / warnings`；`issues` 只列需要复核的 warning/error。
2. 用 `shell_killer_annotate` 生成新的 `.docx` 与 `.audit.json`。返回中的 `validation.checks` 六项全为 true 才是结构校验通过；Word 打开检查仍需人工确认。
3. 原稿不会被覆盖；输入若已含 `%let k_tfl_name=`，工具会报告 `already_annotated` 并停止，防止重复插入。

## 覆盖图的可选列

图的 `K_F_*` 可选列来自 shell 文字规则推断（`figure_spec_inferred` / `figure_needs_review`），必须复核。在独立 JSON 中按图标题写 `figures`，然后用 `spec` 参数传入：

```json
{
  "figures": {
    "图 14.2.1 某曲线(FAS)": {
      "x_char": false,
      "y_char": false,
      "facet": false,
      "series": true,
      "highlow": true,
      "marker_count": 0,
      "x_description": "横坐标原始值：时间(h)",
      "low_description": "纵坐标下界值（low）",
      "high_description": "纵坐标上界值（high）",
      "series_description": "图内系列：剂量组（颜色/点形/线型区分）",
      "series_n_description": "剂量组的排序值"
    }
  }
}
```

带误差线/区间（highlow）的折线图设 `highlow=true`，会按 `K_F_X … K_F_Y [K_F_YC] K_F_L K_F_H …` 的顺序输出下界/上界列；未提供 `low_description`、`high_description` 时，说明分别是“纵坐标下界值（low）”“纵坐标上界值（high）”。`K_F_M1…` 的 `marker_descriptions` 要按图中实际标记写，例如图下人数写 `No. of Patients`。

也可用 `listing_by` 按列表标题覆盖 `K_TFL_BY`。未提供的字段沿用推断值（`highlow` 默认 false）。

## 当前边界

- 其他宏元字符 `&`、`"`、`'` 未自动转义；遇到 `unhandled_macro_char` 先核对 SAS 展开结果。
- 只支持 `.docx`；不处理真正的 `.doc`、旧版二进制文件或图片 OCR。
- 图的可选列和行尾文字是初版推断；需拿实际图样逐图复核后用 `spec` 固化。
