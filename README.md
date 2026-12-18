<p align="center">
  <img src="plugins/bimo/assets/logo.svg" width="88" height="88" alt="BiMo Logo" />
</p>

<h1 align="center">BiMo (Windows Beta · v1.5.0)</h1>

<p align="center">
  <strong>Local-first SEP-1865 MCP App orchestrating ChatGPT Plus (Codex) &amp; Gemini Pro (Antigravity) on Windows using your existing CLI logins.</strong>
</p>

<p align="center">
  <em>跨端双模型控制台（Windows Beta）：基于本机已登录的 Codex 与 Antigravity CLI 实现单模型切换、双模型协作/对比/监督、硬性权限上限控制与双订阅近实时额度监控。</em>
</p>

[Download v1.5.0 / 下载](https://github.com/XShuyeX/BiMo/releases/tag/v1.5.0) · [Windows setup / 安装与升级](chatgpt-desktop/SETUP.md) · [Security / 安全说明](SECURITY.md)

## Quick start / 快速开始

**Windows Beta · v1.5.0** requires Node.js 20+ and the CLI for each model you plan to use. Sign in to Codex and Antigravity for dual-model tasks. Git is required for change previews. This release is unsigned.

1. 下载 [Windows 安装程序](https://github.com/XShuyeX/BiMo/releases/download/v1.5.0/BiMo-Setup-1.5.0.exe) 或 [完整 ZIP](https://github.com/XShuyeX/BiMo/releases/download/v1.5.0/bimo-v1.5.0.zip)，按[指南](chatgpt-desktop/SETUP.md)核对 SHA-256。安装包不包含 Node.js、Codex 或 Antigravity。
2. 双击 EXE，或将 ZIP 解压到固定目录，在该目录打开 PowerShell 并运行 `node bin/bimo.mjs install --local-marketplace`。请保留本地插件市场所在目录。
3. 重启宿主并新建会话，输入“打开 BiMo 控制台”。先用只读模式测试，可在 **Run controls** 中一键点击 **Load Balanced preset** 体验“GPT 严谨把关 + Gemini 清晰主创”。

**1.5.0 双模型优势互补与质量门控更新**　新增阶段感知角色提示词（抑制 GPT 保守套话与 Gemini 夸大倾向）、质量准则同步注入主创与审核阶段、分级审核（`Blockers only` / `Major & blockers` / `Strict`）、创新性保护、协作/执行后**最终成品核验**、**最终统一编辑**消除 `Split` 机械拼接、编辑前后**事实一致性核对**（失败自动修复或回退）、输出简洁度设置、可读性/保守度智能分流（**Smart auto-route**）、**Balanced** 一键预设与本地工作区非敏感质量统计。详见[升级与恢复](chatgpt-desktop/SETUP.md)。

**Upgrading from 1.2.x?** Existing settings remain in `%USERPROFILE%\.bimo`. History is optional. Select **Encrypt existing workspace history** to migrate older workspace files. Check **Run controls** before approving any edits.

---

## Features / 核心特性

| Capability | Details |
| :--- | :--- |
| **Subscription-First Execution** | No separate API key required when using supported ChatGPT Plus (`codex login`) and Google AI Pro (`agy`) sessions. `bimo doctor` checks `codex login status` and warns if Codex uses an API key (never reads `~/.codex/auth.json` directly). |
| **Normal Mode (Single Model)** | Switch between GPT (`GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`) and Gemini (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`) with full reasoning effort sliders. |
| **Orchestrator Mode** | Pair **Decision** models (`Astra` / `Sol` + `Neon` / `Carbon`) with **Execution** models (`Astra` / `Sol` / `Terra` / `Luna` + `Neon` / `Carbon` / `Hydrogen`) in `2→1`, `1→2`, or `2→2` topologies. |
| **Strict Decision Review Rounds (`Collaborate` / `Compare` / `Supervise`, `1–10r`)** | `maxRounds` (`1–10`, quick presets `1r / 2r / 3r / 5r` + custom input) defines explicit **review rounds**: **Collaborate** synthesizes a single candidate proposal (`proposalId`) and verifies that both decision models confirm that exact `proposalId` with `agreed: true`, non-empty content, and zero pending changes (`CONSENSUS`), or halts execution with `DISAGREEMENT` / `INVALID`. **Supervise** grants `#1 Reviewer` up to `N` total review checks (`minimum 2r` when execution models are enabled: pre-exec plan review + post-exec rework gate), outputting immediately on strict JSON `PASS` (`issues: []` and no outstanding fixes) or returning the deliverable + issues report when exhausted. |
| **2-Executor Strategies** | **Split** (runs sequentially when workspace is writable to prevent concurrent file write collisions; parallel in read-only mode) or **Compare** (forces read-only mode when competing executors share a workspace). Split passes the full compact task and `context_brief`. |
| **Server-Enforced Permissions & Routing Lock** | Presets (`Read-only`, `Workspace`, `Auto`, `Full`) and `workingDir` act as a hard server-side ceiling. `Lock routing` (`lockOrchestration`, **enabled by default**) also prevents model tool calls from changing decision mode, rounds, topology, or aliases; callers cannot enable `BiMo` when `Off`. |
| **Near-Real-Time 5h & 7d Quotas** | Reads GPT Plus rolling 5h/weekly quotas via `codex app-server` and Gemini Pro 5h/weekly quotas via `agy usage --output-format json` (`agy >= 1.5.22`, 60-second local cache). |
| **Opt-In History Privacy** | Run history persistence (`saveHistory`) is **off by default**. New history uses Windows DPAPI and lock-guarded files partitioned per workspace hash (effective `workingDir`, unique/sorted host MCP workspace roots, or `cwd`), is excluded from model-visible `structuredContent`, separates `Clear` (`scope: 'current'`) from `Clear legacy` (`scope: 'legacy'`), and verifies disk removal. |
| **Dual-Model Complementarity & Output Quality (`v1.5.0`)** | **Role prompts** suppress GPT defensive filler while keeping rigor, and keep Gemini clear/creative while curbing exaggeration; shared **Quality & review criteria** reach creators on round 1; **Final output review** checks executed deliverables; **Unified editor + Verify consistency** merges Split outputs and rolls back cleanly if facts are dropped or overstated; **Severity gating**, **Output style**, **Protect creativity**, **Smart auto-route**, **Balanced** preset, and aggregate workspace quality stats keep runs crisp and reliable. |

---

## Run controls / 任务控制

Expand **Run controls** to see active calls, duration and budget. **Stop** cancels this server's active run. The last completed run can be exported as Markdown until another run starts or you clear current history. Exports are plaintext. Hosts can restrict file downloads.

- Defaults are 20 CLI calls (to accommodate default Collaborate/Split with post-execution review, unified edit, and fact consistency checks) and 15 minutes per task, with early stopping after three identical proposal rejections or repeated review instructions. Set repetitions to 0 to disable. Run budget counts CLI calls (`estimate()` accounts for decisions, executors, final output review, unified editor, and consistency verification) and refuses to start if the minimum cannot fit. Saved limits stay unchanged.
- **Output quality & complementarity**: configure **Output style** (`Concise` / `Balanced` / `Detailed`), **Review gate** (`Blockers only` / `Major & blockers` / `Strict`), **Auto-route** (`Off` / `Smart`, routing short read-only Q&A to 1 direct call while keeping complex/writable tasks on full orchestration), **Role prompts**, **Final output review**, **Unified editor**, **Fact verification**, and **Protect creativity**, or click **Load Balanced preset** (`Supervise #1 GPT -> #2 Gemini`, no extra executors, `2r`, anti-exaggeration rubric). Aggregate **Quality stats** stay local (`quality-metrics-<workspaceHash>.json`) with integer counters only.
- After a time or quota stop, an available draft (up to 16,000 characters) is marked incomplete. It cannot be applied or added to history. Clear removes the current server's report and events. Discard a pending diff separately.
- A nonzero quota floor stops further calls when a reported window reaches the floor or the provider reports no usable quota. Usage data may lag by 60 seconds. CLI version display refreshes after 30 seconds or on a manual environment check. Activation and permission settings are read separately. Quality & review criteria are sent across creators, executors, and reviewers (retaining required JSON schemas).
- Save up to 12 routing presets per workspace. Loading a preset changes the shared active route and workspace limits, keeping permissions, activation, history and retention unchanged.
- History is off by default. Windows DPAPI protects new saved records for the current Windows account. **Encrypt existing workspace history** migrates the selected workspace. Zero days keeps up to 50 records. Shortening retention removes expired records on save or subsequent access. Clear old unscoped history separately.

### Review edits / 审核文件修改

Select one absolute Git repository root under **Working dir**. Use a clean checkout with a commit, without symlinks or submodules. Open **Run controls** before starting a writable task. Approve the first write request to create a temporary snapshot of tracked files. This approval covers all execution and rework calls in that run. The CLI runs there with at most workspace editing permissions. Review the text diff, then choose **Apply reviewed changes** or **Discard preview**. Undo remains available in this server until the next run, provided the files and Git baseline have not changed. Failed reviews cannot be applied. Binary patches and patches over 512 KiB are unsupported.

可写任务需要先在面板中批准。BiMo 将干净的 Git 工作区复制到临时目录，在副本中执行任务，审核通过后由用户决定是否应用差异。请在下一次运行前完成撤销。历史记录默认关闭，导出的 Markdown 为明文。临时副本不提供操作系统级隔离，仍需要可信任的宿主、CLI 和项目。

## Supported Models & Effort Tiers / 支持模型与档位

- **GPT (`codex`)**:
  - `GPT-6.3 Astra`: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`
  - `GPT-6.2 Sol`: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`
  - `GPT-6.1 Terra`: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`
  - `GPT-6 Luna`: `low`, `medium`, `high`, `xhigh`, `max`
- **Gemini (`agy`)**:
  - `Gemini 4 Neon`: `low`, `medium`, `high`, `xhigh`
  - `Gemini 4 Carbon`: `low`, `medium`, `high`
  - `Gemini 4 Hydrogen`: `low`, `medium`, `high`, `xhigh`

---

## Windows Installation / Windows 安装指南 (Beta)

Prebuilt zero-runtime-dependency bundles (`plugins/bimo/dist/server.cjs` and `plugins/bimo/dist/app.html`) ship inside each tagged release.

### 1. Prerequisites / 前置依赖
- **Node.js 20+** (`>= 20.0.0`)
- **OpenAI Codex CLI** (signed in with ChatGPT Plus/Pro):
  ```powershell
  npm install -g @openai/codex
  codex login
  ```
- **Google Antigravity CLI (`agy >= 1.5.22` with [stream-json input and output](https://antigravity.google/docs/cli/headless/))**. Tested with 1.5.32. Sign in with your Google account:
  ```powershell
  irm https://antigravity.google/cli/install.ps1 | iex
  agy
  ```

### 2. Windows Terminal Sandbox Compatibility

Per [Google Antigravity Terminal Sandbox documentation](https://antigravity.google/docs/sandbox/), `agy --sandbox` OS-level terminal isolation on Windows requires **Windows 11 24H2 (build 26100)+ with the Aug 2026 or later Windows update** (starting with AGY CLI 1.4.4, `--sandbox` is a no-op on unsupported Windows builds):

| Windows Version | `agy --sandbox` OS Isolation |
| :--- | :--- |
| Windows 10 | ❌ Not available |
| Windows 11 23H2 (`< 26100`) | ❌ Not available |
| Windows 11 24H2 (`26100`) without Aug 2026+ update | ⚠️ Requires OS update |
| Windows 11 24H2+ (`>= 26100` updated / `26200+`) | ✅ Supported |

Run `node bin/bimo.mjs doctor` to inspect your exact Windows build (`compatible` / `unknown` / `unsupported` — never falsely marked live-`verified` from OS version alone).

### 3. Windows setup / 安装

See the [Windows installation and upgrade guide](chatgpt-desktop/SETUP.md) for checksums, single-host setup, troubleshooting and rollback. Use the **release ZIP** for the no-build package. GitHub's automatic source archives contain the development tree.

From the extracted ZIP, install the bundled build with one command:

```powershell
node bin/bimo.mjs install --local-marketplace
```

For a GitHub-backed Codex marketplace pinned to the v1.5.0 tag, use the verified release script:

```powershell
powershell.exe -NoProfile -File .\scripts\install-windows.ps1 -Version v1.5.0
```

### 4. CLI Maintenance & Exit Codes

```powershell
node bin/bimo.mjs doctor                 # Independent Antigravity + Codex checks, Windows sandbox status, stdio MCP probe
node bin/bimo.mjs doctor --skip-agy      # Verify Codex-only installations cleanly
node bin/bimo.mjs update --from-release --version v1.5.0  # Download & SHA-256 verify full bimo-vX.Y.Z.zip package, backup + update both hosts
node bin/bimo.mjs rollback               # Restore latest Antigravity + Codex cache backup & pin marketplace ref
node bin/bimo.mjs uninstall              # Ownership-guarded (.bimo-managed.json) removal of BiMo-managed files
```

| Exit Code | Meaning |
| :--- | :--- |
| `0` | All requested hosts installed & verified |
| `1` | Fatal install or MCP probe failure |
| `2` | Partial success (e.g. Antigravity succeeded, Codex Desktop locked cache) |
| `3` | Missing dependency (`Node < 20`, missing CLI, or `agy < 1.5.22`) |
| `4` | Installed cleanly; waiting for CLI sign-in (`codex login` / `agy`) |
| `5` | Install failed AND automatic rollback failed |

### 5. Host compatibility

Codex Desktop and Antigravity can use local stdio plugins. Interactive approvals need a host that can render the panel and return private MCP metadata. For ChatGPT custom connectors see [host limitations](chatgpt-desktop/SETUP.md#chatgpt).

## Development from Source / 源码开发与测试

```powershell
git clone https://github.com/XShuyeX/BiMo.git
cd BiMo
npm ci
npm run typecheck   # TypeScript strict check
npm run build       # Bundle plugins/bimo/dist/server.cjs & app.html
npm test            # Security, supervision/consensus, lifecycle, & stdio MCP E2E tests
node bin/bimo.mjs doctor --ci
```

## Privacy & Security / 隐私与安全设计

- **Local-first orchestration**: Configuration and quotas stay on your machine under `%USERPROFILE%\.bimo\`. Model inference calls your local `codex` and `agy` CLI sessions using your existing accounts. Prompts and model outputs may be sent to the selected providers.
- **No direct auth file reading**: `bimo doctor` checks `codex login status` and `codex app-server` rather than opening `~/.codex/auth.json`.
- **Context brief limit**: `context_brief` is capped at **300 characters** on the server (`MAX_CONTEXT_BRIEF_CHARS = 300`).
- **Privacy defaults**: Run history persistence is **disabled by default** (`saveHistory: false`), scoped per workspace hash when enabled, excluded from model-visible tool outputs, and verified deleted when cleared. Prompts are passed via `stdin` (never OS process arguments).

## Windows packaging

After `npm ci`, `npm run build` and `npm test`, run `powershell -NoProfile -File scripts/package-windows.ps1`. The script uses the .NET Framework 4.x compiler, creates the complete ZIP and setup executable, verifies the embedded payload and writes SHA256SUMS.txt to dist. Supply `-SigningThumbprint` for an installed code-signing certificate with a private key and optionally `-TimestampServer`. Verify the resulting Authenticode status before publishing.

## License

[MIT](LICENSE)
