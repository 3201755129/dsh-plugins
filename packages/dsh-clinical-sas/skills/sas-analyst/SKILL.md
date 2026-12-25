---
name: sas-analyst
description: 在本机运行 SAS 9.4 程序、排查 SAS 日志与 .lst 输出、批量跑临床数据核查作业时使用。含沙箱下正确调用配方（-sasuser 必须在工作区内、cmd 等待 + $LASTEXITCODE 取真实退出码）、退出码 0/1/2/111/112/104 的含义、日志编码判断，以及结果检查顺序。
---

# 本机 SAS 9.4 批处理

可执行文件：`C:\Program Files\SASHome\SASFoundation\9.4\sas.exe`（不在 PATH，必须写全路径）。

> 2026-11-20 按实测重写。旧版本的 `cmd /c "... & echo SAS_EXIT=%ERRORLEVEL%"` 写法是**错的**：`%ERRORLEVEL%` 在 cmd 解析命令时已展开，永远打印旧值（通常 0），退出码 111 会被当成成功；"必须申请完整权限""中文路径不行""`-batch` 不能和 `-nosplash` 混用"等结论也已证伪。

## 标准调用（照抄）

```powershell
$w  = (Get-Location).Path
$exe = "C:\Program Files\SASHome\SASFoundation\9.4\sas.exe"
New-Item -ItemType Directory -Force -Path "$w\saswork","$w\sasuser" | Out-Null
Remove-Item "$w\job.log","$w\job.lst" -ErrorAction SilentlyContinue
cmd.exe /c "`"$exe`" -batch -nosplash -noterminal -sysin `"$w\job.sas`" -log `"$w\job.log`" -print `"$w\job.lst`" -work `"$w\saswork`" -sasuser `"$w\sasuser`""
"SAS_EXIT=$LASTEXITCODE   LOG=$([bool](Test-Path "$w\job.log"))"
```

- 工作区里有 `scripts\sas_run.cmd` 就直接用：`scripts\sas_run.cmd job.sas`（第二个参数可传 u8 配置路径），它会固定路径、删旧日志、打印真实退出码和 ERROR/WARNING 计数。
- `-print` 决定是否产出 `.lst`；不给就只有 `.log`。
- 长作业用后台 job（`run_in_background`），**等它结束再读**日志；中途读会读到半截。
- 先删旧 `.log`/`.lst`，否则失败时容易读到上一次的残留。

## 三条铁律

1. **`-sasuser` 必须指向工作区内**。站点默认配置是 `C:\Users\<你>\Documents\My SAS Files\9.4`，沙箱不可写 → 内核初始化失败。用 u8 配置（`nls\u8\sasv9.cfg`）时 **`-work` 也必须给**，因为该配置把 WORK 钉在 `D:\SASWORK`。
2. **退出码在 cmd 之外取**（`$LASTEXITCODE`），不要用 cmd 里的 `%ERRORLEVEL%`。
3. **没有 `.log` = 内核初始化失败（111/112）**，不是程序问题。别改代码，先查 `-sasuser`/`-work`。

## 为什么（站点配置与沙箱）

| 配置 | SASUSER | WORK | 编码 |
|---|---|---|---|
| `nls\zh\sasv9.cfg`（站点默认） | `?FOLDERID_Documents\My SAS Files\9.4` | `!TEMP\SAS Temporary Files` | `euc-cn`（GBK） |
| `nls\u8\sasv9.cfg` | 同上 | `D:\SASWORK` | UTF-8 |

DSH 的 workspace-write 沙箱只允许写工作区（TEMP 是会话临时目录，可写）。`SASUSER` 在 Documents 就一定失败。实测耗时：

- 成功启动（默认 zh 配置，已热）≈ 9.4 秒；u8 配置 ≈ 0.4 秒。
- 只给 `-work`（缺 SASUSER）：**111**，75.3 秒，无日志。
- 两个都不给：**111**，31.6 秒，无日志。
- u8 配置只给 `-sasuser`（缺 `-work`）：**112**，114 秒，无日志。

失败比成功慢 3–12 倍，且什么都不产出——这就是"经常失败/卡住"的主要来源。历史 130 个会话里 4 个会话、6 次出现 `SASXKINI PHASE 3`。

## 退出码

| 码 | 含义 | 处理 |
|---|---|---|
| 0 | 成功 | 看日志 WARNING 条数 |
| 1 | 只有 WARNING | 逐条判断，别当失败 |
| 2 | 程序有 ERROR | 读日志 ERROR 行（可能是 `libname` 探测，结合上下文） |
| 111 / 112 | 内核没起来（SASUSER/WORK 不可写） | 查 `-sasuser`/`-work` 是否在工作区内且可写；不要重试同样参数 |
| 104 | 日志/列表文件被占用 | 有别的 sas.exe 或编辑器开着同一个文件；等它结束或换文件名 |
| 116 | 启动参数/环境异常 | 检查 `-sysin` 路径与引号 |

## 进程等待的坑

- `sas.exe` 是 GUI 子系统程序：PowerShell 里 `& $exe args` **0.01 秒就返回**，`$LASTEXITCODE` 不可用，日志要 ~9 秒后才出现。表现为"跑完了但没输出"。
- `Start-Process` 在沙箱内其实可用，但**缺 `-sasuser` 时 SAS 会进入交互 GUI**（窗口标题 `SAS Message Log`），无控制台、静默挂起 >180 秒，被工具超时转成后台 job 后继续占着 SASUSER/WORK。不要用 `Start-Process` 跑批。
- 同一作业重跑前确认没有残留 `sas.exe`；残留进程会让后续作业 111 或报 `无法清除或重新分配逻辑库"MACSTORE"，因为仍在使用中`。
- 两个作业可以共用 `saswork`/`sasuser`（实测都 exit 0），但**不能共用同一个 `.log`/`.lst`**（第二个退出码 104）。

## 结果检查顺序

1. 退出码（`SAS_EXIT=`）。111/112 直接按环境问题处理。
2. `.log` 是否存在。不存在 → 内核失败，不要再找 ERROR。
3. 日志里 `ERROR` / `WARNING` 条数与行号；`ERROR` 可能是无害的 `libname` 探测，结合上下文。
4. `.lst` 才是结果：先看头部（时间、过程名、by 组），再看统计量，核对行数/缺失/组别数。
5. 结论给「退出码 + ERROR/WARNING 条数 + 关键统计量」，不要只说"跑完了"。

注意：`data _null_`、`proc sql noprint` 这类作业即使给 `-print` 也不会产生 `.lst`，缺 `.lst` 不等于失败。

## 日志编码

默认 zh 配置写 GBK（`euc-cn`），u8 配置写 UTF-8。判断方法：先读前 20 行。

```powershell
Get-Content $log -Encoding UTF8    -TotalCount 20   # 全是乱码就换
Get-Content $log -Encoding Default -TotalCount 20   # 系统 ANSI（中文 Windows 即 GBK）
```

批量扫描用 Python 时对应 `utf-8` 和 `gbk`。给用户看的中文输出要按正确编码解码后再呈现。控制台里显示乱码是**显示问题**，不是数据错误。

## 划分工具边界

- **SAS 负责**：统计过程、数据集生成、格式/宏、ODS 报表。
- **Python 负责**：xlsx/docx/pdf 的读写与比对、日志批量扫描、大文本 diff。
- **Office 技能负责**：把结果落成 docx/xlsx/pptx 交付件。

不要用 SAS 的 `proc import` 去啃复杂 xlsx（合并单元格、多表头、中文工作表名），先用 Python 读成干净 CSV。

## 工作区约定

- 中间文件一律落在工作区：`work/`、`out/`、`saswork/`、`sasuser/`。
- 一个作业一组同名产物：`xxx.sas`、`xxx.log`、`xxx.lst`。
- 不要在 `C:\` 根、`Program Files`、用户 Documents 下建库或写日志。
- 中文路径：`-sasuser`、`-sysin`、`-log`、`-print` 用中文路径都正常（2026-11-20 实测）。
  **`-work` 不要用含中文的目录**：2026-11-27 实测，C: 盘工作区内中文 WORK → exit 112、无日志、空转约 9 s；同样的中文 WORK 在 D: 项目目录内正常（D: 项目 `saswork` 与当日日志可证）。WORK 用 ASCII 路径（如 `%TEMP%\dsh_sas_work`）；`scripts\project_check.ps1` 会在 112 时自动用 ASCII WORK 重试。
  **不要**为了"避开中文"去改整个项目路径或申请完整权限——只有 WORK 这一个参数需要 ASCII。
- 交付前把 `.log` 里的 `WARNING` 数清楚，写进结论。

## 许可有效期

当前站点：**GUANGDONG PROVINCIAL HOSPITAL OF CHINESE MEDICINE，SITE 70340416**，SETINIT `EXPIRE='30OCT2027'`，警告期至 14NOV2027（2026-11-23 换的新 SID；此前是同济 70291240，已于 2026-12-04 停用）。到期后所有调用都会失败（与调用方式无关），届时需要换 SID，不要当代码问题排查。

## 换 SID（2026-11-23 实测）

两条路，**都必须管理员权限**（UAC 弹窗；非提权写 `Program Files` 直接 `UnauthorizedAccessException`）：

1. **官方 GUI**：`"C:\Program Files\SASHome\SASDeploymentManager\9.4\sasdm.exe" -renew`（开始菜单 `SAS\Utilities\Renew SAS Software 9.4`），选 SID 文件 → 下一步 → 完成。
2. **脚本化**：从 SID `.txt` 里抽出 `PROC SETINIT RELEASE='9.4'; ... SAVE; RUN;` 段落存成 `.sas`，提权后按标准配方跑 `sas.exe -batch`。
   - 实测 `SAVE` 把授权写进 `!SASROOT\core\sashelp\core.sas7bcat`，**`core\sasinst\setinit.sss` 本身不变**（那是安装时的种子文件）；两者都要落到新 SID 才算完整，改前把 `setinit.sss` 备份成 `setinit.sss.bak_<时间戳>`。
3. **验证**：`proc setinit noalias;` 看 `软件安装点编号` / `截止日期` / `警告期`，并确认启动日志的到期 WARNING 归零。`proc setinit` 的输出进 `.log`，不一定生成 `.lst`。
4. Enterprise Guide / SAS Studio 需重启才重新读取授权；同一台机换 SID 不影响已有数据与程序。
