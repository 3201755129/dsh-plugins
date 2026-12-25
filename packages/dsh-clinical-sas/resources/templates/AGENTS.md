# 项目规则（SAS / SDTM / ADaM / TFL）

## 环境（2026-11-20 口径，不要改回旧写法）
- SAS：`C:\Program Files\SASHome\SASFoundation\9.4\sas.exe`，批处理运行。
- 跑批用 `scripts\sas_run.cmd <file.sas>`；或 `cmd.exe /c` 等待后取 `$LASTEXITCODE`。
  **禁止** `cmd /c "... & echo %ERRORLEVEL%"`（解析期展开，111 会伪装成 0）。
- `-sasuser`/`-work` 必须在项目目录内；没有 `.log` 按 111/112 处理，先查路径，别先改程序。
- 开工第一天跑 `scripts\project_check.ps1 -ProjectDir <本项目目录>` 自检。
- xlsx/docx/pptx 用 Python（pandas/openpyxl/python-docx）；复杂表格（合并单元格、多表头、中文表名）不要用 `proc import` 硬啃。
- 项目中途**不升级**插件/模型/DSH 版本；要升级先问，升级后先跑冒烟作业。

## 跑批与回读
- 跑完只回读：`Select-String -Path out\xxx.log -Pattern '^(ERROR|WARNING)'` 计数 + 结尾若干行。
- `.lst` 只按需取表头/前 20 行；超过 200 行的输出先写 `out\`，只报"已写入 + 摘要 + 计数"。
- 日志编码：zh 配置 GBK（euc-cn）、u8 配置 UTF-8；读之前先试 UTF-8，乱码换 `-Encoding Default`。
- 一个作业一组同名产物：`xxx.sas` / `xxx.log` / `xxx.lst`，不要和别的作业共用同一 log（104）。

## 修改纪律（重点）
- 只改指定行/段/分支；**禁止整份重写**，禁止"顺手优化"别的部分。
- 改前先读当前内容；若与上次读到的不同（可能是我手改的），先报差异再动手。
- 改前备份：`xxx.sas` → `xxx.sas.bak_<日期>`；xlsx 改动前另存 `_bak_<日期>`。
- 改后必须：重跑 + 与旧版比对（行数 / 业务键 / 逐变量差异数），把差异数量写进结论。
- 探查或核查脚本只保留带参数的一份（`scripts\probe.py --what ...`），禁止 `probe2/probe3`、`verify2/verify3` 复制多份。

## 口径与验证
- 口径以 `decisions.md` 为准；`decisions.md` 没写的先问，不要自行发挥；与已有条目冲突时停下来问。
- 比对优先级：观测数 → 排序/业务键 → 逐值。前一层不过，不进下一层。
- 比对脚本：`scripts\pv_compare.py --p ... --v ... --keys ... --out out\pv_<域>_<日期>`；对话里只给计数 + 3 条例子。
- P/V 端或新旧版差异：先给差异计数与典型例子，再问是否继续展开。
- "没记录=没发生"、未查记录、部分日期、单位换算、cut-off 规则这类边界，一律按 `decisions.md` / `docs\` 里写明的口径，不按惯例猜。

## 交付
- 交付物写 `deliver\`，文件名带版本与日期：`<项目号>_<类型>_V<版本>_<日期>.xlsx|docx`；旧版保留，不覆盖。
- docx/xlsx 交付前自检：用 office 技能渲染成图看一眼（页数、表格、断行），再交付。
- 结论给「退出码 + ERROR/WARNING 条数 + 关键统计量/差异数」，不要只说"做完了"。

## 目录与范围
- 只操作本项目目录，不遍历整个磁盘；不读 `ownCloud`/同步盘目录（占位符会触发下载）。
- 输入文件用 `@路径` 引用，不要凭印象猜路径；找不到就问。
- 中间产物 `out\`、程序 `scripts\`、文档 `docs\`、交付 `deliver\`；根目录保持干净。

## 交接
- 每完成一个里程碑：更新 `handoff.md` 与 `todo.md`；新口径追加 `decisions.md`（日期 + 决定 + 原因）。
- 收尾必写：当前结论、关键文件、未完成项、下一轮第一句指令。
