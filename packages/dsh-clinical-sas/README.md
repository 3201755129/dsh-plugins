# 临床 SAS 工具箱（dsh-clinical-sas）

面向 DeepSeek Harness 的临床统计编程插件：把临床 SAS 编程里最容易出错的三个动作变成结构化工具，并随包提供两份技能。

| 工具 | 用途 |
|---|---|
| `sas_run` | 运行 SAS 9.4 批处理，返回真实退出码、ERROR/WARNING 计数、日志尾部与 `.log/.lst` 路径；自动选 `-sasuser/-work`，C: 盘工作区的中文路径改用 ASCII WORK。 |
| `pv_compare` | P/V 两端、新旧两版、spec↔程序的数据集比对，固定顺序：观测数 → 排序/业务键 → 逐值；报告落到 `out/`，只把判定与计数带回对话。 |
| `project_init` | 建一个 DSH 临床 SAS 项目骨架：`AGENTS.md`、`handoff.md`、`decisions.md`、`todo.md`、开工清单、提示词库及 `scripts/` 下的跑批/自检/比对脚本。已有文件不覆盖。 |
| `sas-analyst`、`pv-compare` 技能 | 随包附带，提供跑 SAS 的口径、退出码解释与三层比对 SOP。技能在新会话加载。 |

## 安装

需要 **DSH Desktop 0.3.x**，仅支持 **Windows**（依赖本机 SAS 9.4 与 cmd/PowerShell 约定；已在 DSH `0.3.0-rc.4` / Windows x64 上加载验证）。

从 [GitHub Release](https://github.com/3201755129/dsh-plugins/releases/latest) 下载 `dsh-clinical-sas-1.0.2.tgz`，然后在 DSH 的 **Plugins** 页面选择该 tarball 安装；或让助手用 `plugin_manager` 的 `install_bundle` 指向该 tarball 的路径或 URL。安装后确认 bundle 已启用；技能在新建会话后可用。

## 依赖与默认配置

- 默认 SAS 可执行文件：`C:\Program Files\SASHome\SASFoundation\9.4\sas.exe`（不在 PATH）。
- `pv_compare` 需要 Python 3.10+ 与 pandas（DSH Desktop 自带 Python）。
- 本包暂不声明 Config schema；改默认值可用 `index.js` 顶部的 `DEFAULTS`，或在启动 DSH 前设置环境变量：
  `CLINICAL_SAS_EXE`、`CLINICAL_SAS_PYTHON`、`CLINICAL_SAS_WORKMODE`、`CLINICAL_SAS_ALLOW_OUTSIDE=1`、`CLINICAL_SAS_TIMEOUT`、`CLINICAL_SAS_LOG_TAIL`。

## 使用边界

- `sas_run` 直接拉起 `sas.exe`，不经过 DSH 的命令审批；`allowOutsideWorkspace=false` 时，输入路径限制在当前会话工作目录内。只在可信项目里使用或显式放开。
- `project_init` 只写文件，不注册工作区；注册工作区仍需在 DSH 界面里完成。
- 脚本通过 `cmd.exe /c` 等待进程，再取真实退出码；退出码 0/1/2/111/112/104 的含义见技能文本。
- DSH 仍是开发者预览版，升级后需重新验证工具注册与参数 schema。

详细说明与验证记录见 [docs/DETAIL.md](docs/DETAIL.md)。

## 许可证

MIT。欢迎在 DSH 中试用并按自己的项目需要调整默认值。
