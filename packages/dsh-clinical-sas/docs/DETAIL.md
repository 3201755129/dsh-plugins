# 临床 SAS 工具箱（clinical-sas）

一个 DSH bundle，两件事：把临床 SAS 编程里最容易出错的三个动作变成结构化工具，并附上对应的技能文本。

- 工具：`sas_run`、`pv_compare`、`project_init`
- 技能：`sas-analyst`（SAS 跑批与日志口径）、`pv-compare`（P/V 三层比对 SOP）
- 版本：1.0.2 · 目标 DSH `>=0.2.2-rc.5 <0.4.0-0` · 仅 Windows（SAS 9.4 本机路径 + cmd/PowerShell 约定）

## 用途

| 工具 | 解决什么问题 |
|---|---|
| `sas_run` | 不用再手写 `cmd.exe /c "sas.exe ..."` 和 `%ERRORLEVEL%`：工具直接返回 `SAS_EXIT`、`ERROR/WARNING` 行数、日志尾部、`.log/.lst` 路径；自动处理 `-sasuser/-work`，C: 盘中文路径自动换 ASCII WORK（避免 112 且无日志） |
| `pv_compare` | P/V 两端、新旧两版、spec↔程序核对：固定三层顺序（观测数 → 排序/业务键 → 逐值），前层不过不进下层；报告写 `out\`，对话里只给判定与计数 |
| `project_init` | 一条命令建项目骨架：`AGENTS.md`、`handoff.md`、`decisions.md`、`todo.md`、开工清单、提示词库、`scripts\`（跑批/自检/比对脚本）、`out\ deliver\ docs\`；已存在文件不覆盖 |

## 安装

从 [GitHub Release](https://github.com/3201755129/dsh-plugins/releases/latest) 下载 `dsh-clinical-sas-1.0.2.tgz` 后在 DSH 的 **Plugins** 页面选择该 tarball；或由智能体调用 `plugin_manager` 的 `install_bundle` 指向该 tarball 的路径或 URL。

安装后插件面板出现「临床 SAS 工具箱」；**新会话**的工具体与技能目录里出现上述工具/技能。

**配置方式（重要限制）**：本包暂不声明 Config schema（插件详情页的配置区为空，`Config.listConfigs` 显示 `absent`）。改默认值有两种方式：

1. 改 `index.js` 顶部 `DEFAULTS`（`sasExe` / `pythonExe` / `workMode` / `allowOutsideWorkspace` / `timeoutSec` / `maxLogTailLines`），改完重装或重启 dsh；
2. 启动 dsh 前设环境变量：`CLINICAL_SAS_EXE`、`CLINICAL_SAS_PYTHON`、`CLINICAL_SAS_WORKMODE`、`CLINICAL_SAS_ALLOW_OUTSIDE=1`、`CLINICAL_SAS_TIMEOUT`、`CLINICAL_SAS_LOG_TAIL`；

## 限制（请如实告知使用者）

- **仅 Windows**：依赖 `sas.exe` 批处理、`-sasuser/-work`、GBK/UTF-8 日志现象；未在 Linux/macOS 验证。
- `sas_run` 直接拉起 `sas.exe`，没有走 DSH 的命令审批流程；路径默认限制在会话工作目录内（`allowOutsideWorkspace=false`），但请只在可信项目里使用。
- `pv_compare` 依赖 DSH 自带 Python（pandas）；没有 Python 时返回不可运行（exit 2）。
- `project_init` 只写文件、不注册工作区；注册工作区仍需在 GUI 里做。
- 技能只在**新会话**加载；已开的会话沿用旧目录。
- DSH 是开发者预览版，升级后需重新验证工具注册与参数 schema。

## 验证记录（2026-11-27）

- 安装：`plugin_manager install_bundle` → `application: applied`；工具与技能在**当前会话**即热加载生效。
- `project_init`：`dir=tmp/plugin-e2e` → `created=9 skipped=0`（6 个模板 + 3 个脚本），重复调用不覆盖。
- `sas_run`：冒烟作业 → `SAS_EXIT=0 LOG=yes ERROR=0 WARNING=0`，`.log/.lst` 正常；`sysin` 不存在 → 明确报错；**C: 盘中文路径** → 自动 `work=temp` 且 `exit 0`（旧配方下该场景为 112 且无日志）。
- `pv_compare`：值差场景 → `DIFFERENCES FOUND (exit 1)` 且 Markdown 报告落盘；同一文件自比 → `IDENTICAL (exit 0)`；脚本层另验证过 `.sas7bdat` / `.xlsx` 输入与键集合差场景。
- `pv_compare.py` 脚本：4 行测试集三类场景（键集合差 → L2 diff、L3 skipped、exit 1；单值差 → L3 diff、exit 1；完全一致 → IDENTICAL、exit 0）。
- 未验证：插件面板里的标题/图标/详情页渲染（无浏览器控制），请安装后在 **Plugins** 面板目视确认一次。
