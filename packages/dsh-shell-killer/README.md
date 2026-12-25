# dsh-shell-killer

一个 DeepSeek Harness（DSH）插件，把临床 TFL Shell 的 `.docx` 转成带绿色斜体 SAS 宏注释的新副本。**原稿不会被覆盖。**

插件只装一次，内部提供两个配套工具和一个使用技能：

- `shell_killer_inspect`：只读检查表、图、列表、脚注和待复核问题；
- `shell_killer_annotate`：生成新的 `.docx` 和审计 JSON，并核对原稿内容、字体样式和文件包完整性。

## 安装

发布到 npm 后，在 DSH 的插件管理页（Plugins）添加插件 `dsh-shell-killer`，或让助手用 `plugin_manager install_bundle` 安装该包名。离线安装时，把 `dsh-shell-killer-0.1.0.tgz` 发给对方，在插件管理页选择该本地 tarball 即可。

需要 **DSH Desktop 0.3.x**（开发验证版本 0.3.0-rc.4，Windows x64）。桌面版自带的 primary runtime 已含 Python、`python-docx` 和 `lxml`，安装此插件后不需要另装 Python 或 pip 包。非 Desktop 的 DSH profile 需要 Python 3.10+ 和这两个包，或设置环境变量 `SHELL_KILLER_PYTHON` 指向可用的 Python。

## 使用

1. 用 `shell_killer_inspect` 检查 shell，查看 `summary`、待复核 `issues`；传 `item` 可看单个 TFL 的完整宏。
2. 让 `shell_killer_annotate` 输出到新路径；默认在输入旁生成 `*_annotated.docx` 和 `*.audit.json`。`overwrite` 默认不允许覆盖已有输出，更不会覆盖输入。
3. 只有审计报告的 `validation.ok` 为 true 才表示结构校验通过；仍要用 Word 打开检查视觉结果。

输出口径：表 4 行、列表 5 行、图 4 行（图不输出 `K_TFL_LABEL`）；新段落为绿色 `#00B050`、斜体、10 pt 宋体；只改 `word/document.xml`，其余 docx 部件保持原字节。

## 图的复核

图的可选 `K_F_*` 列由 shell 文字规则推断，每次都会返回复核警告；它不能仅靠文字可靠判断所有图，也不会自动读图。对不确定的图，用 `spec` 参数传入 JSON 在 `figures` 段按图标题覆盖，字段和示例见 [docs/USAGE.md](docs/USAGE.md)。未复核的图不应称为最终正确。

## 边界

- 只支持 `.docx`；旧 `.doc` 先另存为 `.docx`。
- 已确认的半角 `, ; %` 转义会自动处理；`&`、`"`、`'` 等只报告 `unhandled_macro_char`，不擅自改写。
- 处理全程在本机；工具不发送文件或网络请求。
- 目前仅在 DSH Desktop 0.3.0-rc.4 / Windows x64 实测。其他操作系统虽已按 DSH runtime 布局查找 Python，但未实测。

许可证：MIT。
