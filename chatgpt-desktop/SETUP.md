# BiMo 2.0.0 · Windows 安装与升级

[发布页 / Release](https://github.com/XShuyeX/BiMo/releases/tag/v2.0.0) · [README](../README.md) · [安全说明](../SECURITY.md)

## 准备环境 / Requirements

- 安装 [Node.js](https://nodejs.org/) 20 或更高版本。需要审核文件修改时，另装 [Git for Windows](https://git-scm.com/download/win)。
- GPT 用户在 PowerShell 运行 `npm.cmd install -g @openai/codex` 和 `codex.cmd login`。使用订阅时选择 ChatGPT 登录。API 密钥可能按量计费。
- Gemini 用户安装 [Antigravity CLI](https://antigravity.google/docs/cli/) 并运行 `agy` 登录。额度查询要求 1.5.22+，模型调用还需要 [stream-json 输入和输出](https://antigravity.google/docs/cli/headless/)。本版使用 1.5.32 实测。
- 双模型任务需要两端 CLI 和相应的模型访问权限。单宿主安装只控制插件注册位置。使用 Google 终端沙箱前请核对 [Windows 系统和补丁要求](https://antigravity.google/docs/sandbox/)。

## 选择一个安装方式 / Choose one method

从 [Release](https://github.com/XShuyeX/BiMo/releases/tag/v2.0.0) 下载所选文件及 [SHA256SUMS.txt](https://github.com/XShuyeX/BiMo/releases/download/v2.0.0/SHA256SUMS.txt)。在下载目录打开 PowerShell，替换下面的文件名即可验证其他附件。

```powershell
$file = 'BiMo-Setup-2.0.0.exe'
$hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
if (-not ((Get-Content .\SHA256SUMS.txt) -contains "$hash *$file")) { throw 'SHA-256 mismatch' }
```

本版 EXE 未做 Authenticode 签名。校验值用于核对文件完整性，无法独立验证发布者身份。请确认下载来源。升级前保存工作并退出宿主，避免插件文件被占用。

### A · Windows EXE

双击 [BiMo-Setup-2.0.0.exe](https://github.com/XShuyeX/BiMo/releases/download/v2.0.0/BiMo-Setup-2.0.0.exe)。仅验证内嵌包可运行 `.\BiMo-Setup-2.0.0.exe --verify`。仅注册 Codex 加 `--skip-agy`，仅注册 Antigravity 加 `--skip-codex`。本地插件市场保存在 `%LOCALAPPDATA%\BiMo\packages`，请保留当前版本目录。

### B · ZIP

下载 [bimo-v2.0.0.zip](https://github.com/XShuyeX/BiMo/releases/download/v2.0.0/bimo-v2.0.0.zip)，解压至固定目录。在包含 `bin` 和 `plugins` 的目录中运行：

```powershell
node bin/bimo.mjs install --local-marketplace
```

无需编译。CLI 安装同样支持 `--skip-agy` 或 `--skip-codex`。保留该目录以便 Codex 解析本地市场。

### C · PowerShell 在线安装

下载并核对 [install-windows.ps1](https://github.com/XShuyeX/BiMo/releases/download/v2.0.0/install-windows.ps1)。在允许执行脚本的 PowerShell 环境中运行：

```powershell
powershell.exe -NoProfile -File .\install-windows.ps1 -Version v2.0.0
```

脚本校验完整 ZIP，再调用 CLI，Codex 使用 GitHub 标签。若策略阻止脚本，请使用 ZIP 方式。无需修改系统执行策略。

## 检查与升级 / Verify and maintain

重启宿主并新建会话，输入“打开 BiMo 控制台”。保持只读，在 **Compare** 模式选择两个决策模型、关闭执行模型，测试“17 + 26 等于几？只返回数字”。正常时两份独立结果均为 43。真实调用会消耗账号额度。

在 ZIP 或 EXE 解压出的版本目录内运行维护命令。仅安装一个宿主时，诊断也加相应的跳过参数。

```powershell
node bin/bimo.mjs doctor
node bin/bimo.mjs update --from-release --version v2.0.0
node bin/bimo.mjs rollback
node bin/bimo.mjs uninstall
```

- `doctor` 应列出所选宿主的版本和 MCP 启动结果。未登录时使用 `codex.cmd login` 或 `agy`，再重试。版本未变化时先退出旧会话，确认没有多个市场指向不同版本。
- `update` 使用 GitHub 发布包。保留本地市场时可直接用新版 EXE 或 ZIP 安装。回滚需要已有的备份，Codex 重新注册可能需要网络。卸载插件后个人配置与历史仍由用户管理。
- 旧记录可在 **Run controls** 中选择 **Encrypt existing workspace history**。新记录由当前 Windows 用户的 DPAPI 保护。导出的 Markdown 是明文。任务内容会交给选中的模型提供商。
- 可写任务需在面板中批准临时 Git 副本，查看差异后另行应用。若无面板或无法批准，请保持只读。当前只支持干净的仓库根目录和不超过 512 KiB 的文本补丁。

## 2.0.0 使用与恢复

- 从旧版本升级时，推荐下载新版 EXE 或 ZIP，或运行上面的新版脚本。旧版 CLI 仍可能先查询 GitHub API 而遇到 403。新版指定版本直接下载并核验整个 ZIP。自动查找版本遇到限流时可使用已登录的 GitHub CLI。失败后指定版本重试。
- 升级保留 Active 开关。已有配置损坏会停用路由并切换到只读。请先检查 `%USERPROFILE%\.bimo\config.json`，重新保存会在旁边保留 `config.json.invalid-*`。若提示工作区限制文件无效，先备份提示中的 `controls-*.json`，再从可信副本恢复。配置和备份可能含有本机路径，请勿公开。
- **Run controls** 默认每次最多调用 20 次（已包含最终成品核验、统一编辑与事实一致性校验预算）。协作 5 轮加一个执行模型或启用完整质量门控时，面板会提示本次可用轮次并支持在 **Balanced** 一键加载双模型优势互补配置。需要全部轮次时手动提高 **Max calls**，保存后再运行。最低要求也无法满足时，任务不会启动。
- 额度或时间耗尽时，如有中间稿会标为未通过，最多显示 16,000 个字符，不能应用，也不写入历史。历史加密或保存失败时保留当前回答，不降级到明文。**Clear** 清理当前工作区的保存记录和当前服务的报告、调用列表。待处理补丁、撤销、其他宿主的会话、已导出文件和宿主聊天记录需单独管理。

## ChatGPT

BiMo runs over local stdio in Codex and Antigravity. Standard ChatGPT custom MCP connections require a [supported remote connection](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt). Do not expose this server publicly. Use a trusted desktop host with app-only controls for interactive approvals.
