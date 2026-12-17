<p align="center">
  <img src="plugins/bimo/assets/logo.svg" width="88" height="88" alt="BiMo Logo" />
</p>

<h1 align="center">BiMo (Windows Beta · v1.3.0)</h1>

<p align="center">
  <strong>Local-first SEP-1865 MCP App orchestrating ChatGPT Plus (Codex) &amp; Gemini Pro (Antigravity) on Windows using your existing CLI logins.</strong>
</p>

<p align="center">
  <em>跨端双模型控制台（Windows Beta）：基于本机已登录的 Codex 与 Antigravity CLI 实现单模型切换、双模型协作/对比/监督、硬性权限上限控制与双订阅近实时额度监控。</em>
</p>

> **Beta Status (Windows Only)**: Verified on Windows (Node.js 20+ & GitHub Actions `windows-latest`). Includes server-enforced permission ceilings, fail-closed consensus & supervision gates, workspace-isolated opt-in history, and SHA-256 verified Windows release installation. See [SECURITY.md](SECURITY.md).

---

## Features / 核心特性

| Capability | Details |
| :--- | :--- |
| **Subscription-First Execution** | No separate API key required when using supported ChatGPT Plus (`codex login`) and Google AI Pro (`agy`) sessions. `bimo doctor` checks `codex login status` and warns if Codex uses an API key (never reads `~/.codex/auth.json` directly). |
| **Normal Mode (Single Model)** | Switch between GPT (`GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`) and Gemini (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`) with full reasoning effort sliders. |
| **Orchestrator Mode** | Pair **Decision** models (`Astra` / `Sol` + `Neon` / `Carbon`) with **Execution** models (`Astra` / `Sol` / `Terra` / `Luna` + `Neon` / `Carbon` / `Hydrogen`) in `2→1`, `1→2`, or `2→2` topologies. |
| **Strict Decision Review Rounds (`Collaborate` / `Compare` / `Supervise`, `1–10r`)** | `maxRounds` (`1–10`, quick presets `1r / 2r / 3r / 5r` + custom input) defines explicit **review rounds**: **Collaborate** synthesizes a single candidate proposal (`proposalId`) and verifies that both decision models confirm that exact `proposalId` with `agreed: true`, non-empty content, and zero pending changes (`CONSENSUS`), or halts execution with `DISAGREEMENT` / `INVALID`. **Supervise** grants `#1 Reviewer` up to `N` total review checks (`minimum 2r` when execution models are enabled: pre-exec plan review + post-exec rework gate), outputting immediately on strict JSON `PASS` (`issues: []`) or returning the deliverable + issues report when exhausted. |
| **2-Executor Strategies** | **Split** (runs sequentially when workspace is writable to prevent concurrent file write collisions; parallel in read-only mode) or **Compare** (forces read-only mode when competing executors share a workspace). Split passes the full compact task and `context_brief`. |
| **Server-Enforced Permissions & Routing Lock** | Presets (`Read-only`, `Workspace`, `Auto`, `Full`) and `workingDir` act as a hard server-side ceiling. `Lock routing` (`lockOrchestration`, **enabled by default**) also prevents model tool calls from changing decision mode, rounds, topology, or aliases; callers cannot enable `BiMo` when `Off`. |
| **Near-Real-Time 5h & 7d Quotas** | Reads GPT Plus rolling 5h/weekly quotas via `codex app-server` and Gemini Pro 5h/weekly quotas via `agy usage --output-format json` (`agy >= 1.5.22`, 60-second local cache). |
| **Opt-In History Privacy** | Run history persistence (`saveHistory`) is **off by default**. Saved history uses lock-guarded JSONL files partitioned per workspace hash (effective `workingDir`, unique/sorted host MCP workspace roots, or `cwd`), is excluded from model-visible `structuredContent`, separates `Clear` (`scope: 'current'`) from `Clear legacy` (`scope: 'legacy'`), and verifies disk removal. |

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

Prebuilt zero-runtime-dependency bundles (`plugins/bimo/dist/server.cjs` and `plugins/bimo/dist/app.html`) ship inside each tagged release.

### 1. Prerequisites / 前置依赖
- **Node.js 20+** (`>= 20.0.0`)
- **OpenAI Codex CLI** (signed in with ChatGPT Plus/Pro):
  ```powershell
  npm install -g @openai/codex
  codex login
  ```
- **Google Antigravity CLI (`agy >= 1.5.22`)** (required for `agy usage`; signed in with Google AI Pro/Workspace):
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

### 3. Pinned Release Installation (SHA-256 Verified)

Run from a cloned repository (only Node.js 20+ required):

```powershell
git clone https://github.com/XShuyeX/BiMo.git
cd BiMo
node bin/bimo.mjs install
```

Or run the pinned release PowerShell installer (`v1.3.0`), which downloads the `install-windows.ps1` / `bimo-v1.3.0.zip` / `dist` release assets + `SHA256SUMS.txt` into a unique GUID temporary folder and **verifies SHA-256 checksums for `install-windows.ps1`, `server.cjs`, and `app.html` before installing**:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1 -Version v1.3.0
```

Or directly from the pinned release tag after inspecting `install-windows.ps1`:

```powershell
$ErrorActionPreference='Stop'; $s=Join-Path $env:TEMP ("bimo-"+[guid]::NewGuid().ToString("N")+".ps1"); try { irm https://github.com/XShuyeX/BiMo/releases/download/v1.3.0/install-windows.ps1 -OutFile $s; powershell -ExecutionPolicy Bypass -File $s -Version v1.3.0 } finally { Remove-Item $s -Force -ErrorAction SilentlyContinue }
```

### 4. CLI Maintenance & Exit Codes

```powershell
node bin/bimo.mjs doctor                 # Independent Antigravity + Codex checks, Windows sandbox status, stdio MCP probe
node bin/bimo.mjs doctor --skip-agy      # Verify Codex-only installations cleanly
node bin/bimo.mjs update --from-release  # Download & SHA-256 verify full bimo-vX.Y.Z.zip package, backup + update both hosts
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

### 5. Host-Specific Registration Notes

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
npm test            # Security, supervision/consensus, lifecycle, & stdio MCP E2E tests
node bin/bimo.mjs doctor
```

## Privacy & Security / 隐私与安全设计

- **Local-first orchestration**: Configuration and quotas stay on your machine under `%USERPROFILE%\.bimo\`. Model inference calls your local `codex` and `agy` CLI sessions using your existing accounts.
- **No direct auth file reading**: `bimo doctor` checks `codex login status` and `codex app-server` rather than opening `~/.codex/auth.json`.
- **Context brief limit**: `context_brief` is capped at **300 characters** on the server (`MAX_CONTEXT_BRIEF_CHARS = 300`).
- **Privacy defaults**: Run history persistence is **disabled by default** (`saveHistory: false`), scoped per workspace hash when enabled, excluded from model-visible tool outputs, and verified deleted when cleared. Prompts are passed via `stdin` (never OS process arguments).

## License

[MIT](LICENSE)
