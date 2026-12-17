<p align="center">
  <img src="plugins/bimo/assets/logo.svg" width="88" height="88" alt="BiMo Logo" />
</p>

<h1 align="center">BiMo (Beta · Windows)</h1>

<p align="center">
  <strong>Local-first SEP-1865 MCP App orchestrating ChatGPT Plus (Codex) &amp; Gemini Pro (Antigravity) using your existing CLI logins.</strong>
</p>

<p align="center">
  <em>跨端双模型控制台（Windows Beta）：基于本机已登录的 Codex 与 Antigravity CLI 实现单模型切换、双模型协作/对比/监督、硬性权限上限控制与双订阅近实时额度监控。</em>
</p>

> **Beta Status (Windows)**: Currently verified and packaged for **Windows** (Antigravity + Codex CLI/Desktop). Read-only security hardening includes server-enforced permission ceilings, fail-closed supervision gates, opt-in workspace-isolated history, and `stdin`-only CLI prompts. See [SECURITY.md](SECURITY.md).

---

## Features / 核心特性

| Capability | Details |
| :--- | :--- |
| **Subscription-First Execution** | No separate API key required when using supported ChatGPT Plus (`codex login`) and Google AI Pro (`agy`) sessions. `bimo doctor` warns if Codex is configured with a pay-as-you-go API key. |
| **Normal Mode (Single Model)** | Switch between GPT (`GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`) and Gemini (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`) with full reasoning effort sliders. |
| **Orchestrator Mode** | Pair **Decision** models (`Astra` / `Sol` + `Neon` / `Carbon`) with **Execution** models (`Astra` / `Sol` / `Terra` / `Luna` + `Neon` / `Carbon` / `Hydrogen`) in `2→1`, `1→2`, or `2→2` topologies. |
| **3 Decision Modes** | **Collaborate** (exchanges compact structured cards — never full chat history — requiring explicit `agreed: true`), **Compare** (independent prompts & model sessions), **Supervise** (ordered `#1 Reviewer` gates `#2 Worker`; strictly requires valid JSON `PASS` with zero issues before advancing). |
| **2-Executor Strategies** | **Split** (runs sequentially when workspace is writable to prevent concurrent file write conflicts; parallel in read-only mode) or **Compare** (enforces read-only mode when competing outputs share a workspace). |
| **Server-Enforced Permissions** | Presets (`Read-only`, `Workspace`, `Auto`, `Full`) and `workingDir` act as a hard server-side ceiling. Decision/review stages stay read-only, and model tool overrides cannot escalate permissions or enable `BiMo` when `Off`. |
| **Near-Real-Time 5h & 7d Quotas** | Reads GPT Plus rolling 5h/weekly quotas via `codex app-server` and Gemini Pro 5h/weekly quotas via `agy usage --output-format json` (with a 60-second local cache). |
| **Opt-In History Privacy** | Run history persistence (`saveHistory`) is **off by default**. Saved history is partitioned by workspace SHA-256 hash and fetched only inside UI-only tools (`app_get_history` / `app_clear_history`), never returned in model-visible `structuredContent`. |

---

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

Prebuilt runtime bundles (`plugins/bimo/dist/server.cjs` and `plugins/bimo/dist/app.html`) are included in the repository.

### 1. Prerequisites / 前置依赖
- **Node.js 20+**
- **OpenAI Codex CLI** (signed in with ChatGPT Plus/Pro):
  ```powershell
  npm install -g @openai/codex
  codex login
  ```
- **Google Antigravity CLI (`agy`)** (signed in with Google AI Pro/Workspace):
  ```powershell
  irm https://antigravity.google/cli/install.ps1 | iex
  agy
  ```

### 2. Recommended Windows Installer (Install / Update / Diagnose / Rollback)

Run the dedicated Windows installer script (uses a unique GUID temporary directory, checks every exit code, creates backups before overwriting, and rolls back automatically on failure):

```powershell
git clone https://github.com/XShuyeX/BiMo.git
cd BiMo
node bin/bimo.mjs install
```

Or run the one-shot PowerShell script cleanly from a cloned/downloaded copy:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1 -Action install
```

Available CLI maintenance commands:
```powershell
node bin/bimo.mjs doctor     # Check Node, Codex/AGY CLIs, auth mode (warns on API key), & MCP stdio probe
node bin/bimo.mjs update     # Backup + update Antigravity & Codex plugins + run doctor
node bin/bimo.mjs rollback   # Restore the most recent Antigravity plugin backup
node bin/bimo.mjs uninstall  # Remove local Antigravity and Codex plugin registrations
```

### 3. Host-Specific Installation

- **OpenAI Codex (Two-step installation)**:
  ```powershell
  codex plugin marketplace add XShuyeX/BiMo
  codex plugin add bimo@bimo
  ```
- **Google Antigravity**:
  ```powershell
  agy plugin install https://github.com/XShuyeX/BiMo/tree/main/plugins/bimo
  ```
  *(If Antigravity Desktop is currently open on Windows and `agy plugin install` reports a file-lock error, use `node bin/bimo.mjs install` which updates safely with backup and automatic rollback.)*
- **ChatGPT Desktop**: See [chatgpt-desktop/SETUP.md](chatgpt-desktop/SETUP.md) for current support notes (standard ChatGPT Desktop custom connectors require remote HTTPS MCP URLs rather than local `stdio`).

---

## Development from Source / 源码开发与测试

```powershell
git clone https://github.com/XShuyeX/BiMo.git
cd BiMo
npm ci
npm run typecheck   # TypeScript strict check
npm run build       # Bundle plugins/bimo/dist/server.cjs & app.html
npm test            # Security, supervision, permission, & stdio MCP E2E tests
npm run doctor      # Verify local Windows environment & MCP startup
```

## Privacy & Security / 隐私与安全设计

- **Local-first orchestration**: Routing, configuration, and quotas stay on your machine under `%USERPROFILE%\.bimo\`. Model inference calls your local `codex` and `agy` CLI sessions using your existing accounts.
- **No active credential collection**: BiMo does not actively collect, store, or manage API keys or OAuth tokens. Keep secrets out of prompts when using third-party models.
- **Privacy defaults**: Run history persistence is **disabled by default** (`saveHistory: false`), scoped per workspace hash when enabled, and excluded from model-visible tool outputs. Prompts are passed via `stdin` (never OS process arguments).

## License

[MIT](LICENSE)
