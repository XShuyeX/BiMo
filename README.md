<p align="center">
  <img src="plugins/bimo/assets/logo.svg" width="88" height="88" alt="BiMo Logo" />
</p>

<h1 align="center">BiMo</h1>

<p align="center">
  <strong>Cross-host SEP-1865 MCP App orchestrating ChatGPT Plus (Codex) &amp; Gemini Pro (Antigravity) using your existing subscriptions — zero extra API fees.</strong>
</p>

<p align="center">
  <em>跨端双模型控制台：基于已有的 ChatGPT Plus 与 Gemini Pro 订阅实现单模型切换、双模型协作/对比/监督、权限控制与双订阅实时额度监控（零额外 API 费用）。</em>
</p>

---

## Features / 核心特性

| Capability | Details |
| :--- | :--- |
| **Zero Extra API Cost** | Calls your local signed-in `codex` CLI (ChatGPT Plus/Pro) and `agy` CLI (Google AI Pro/Workspace) directly. |
| **Normal Mode (Single Model)** | Switch between GPT (`GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`) and Gemini (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`) with full reasoning effort sliders. |
| **Orchestrator Mode** | Pair **Decision** models (`Astra` / `Sol` + `Neon` / `Carbon`) with **Execution** models (`Astra` / `Sol` / `Terra` / `Luna` + `Neon` / `Carbon` / `Hydrogen`) in `2→1`, `1→2`, or `2→2` topologies. |
| **3 Decision Modes** | **Collaborate** (exchanges compact structured cards only — never full chat history — to converge on 1 answer), **Compare** (strictly isolated parallel outputs), **Supervise** (ordered `#1 Reviewer` gates `#2 Worker` until `PASS`). |
| **2-Executor Strategies** | **Split** (assigns complementary subtasks to GPT & Gemini in parallel) or **Compare** (side-by-side deliverables). |
| **Model Permission Controls** | Presets (`Read-only`, `Workspace`, `Auto`, `Full`) or per-provider overrides (`codex` sandbox/approval flags + `agy` mode/sandbox flags + optional working dir). |
| **Live 5h & Weekly Quotas** | Reads GPT Plus rolling 5-hour/weekly quotas via `codex app-server` and Gemini Pro 5-hour/weekly quotas via `agy usage --json`. |
| **Native Composer Preserved** | Keeps each host's native voice input, file attachments, and official chat history. Toggle `Active` / `Off` anytime to bypass BiMo completely. |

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

## Install Directly from GitHub (Zero Build Required) / 从 GitHub 免编译安装

Prebuilt zero-dependency runtime artifacts (`plugins/bimo/dist/server.cjs` and `plugins/bimo/dist/app.html`) are included directly in the repository, so **Node.js 20+** is the only runtime needed — no `npm install` or build step required.

### 1. Prerequisites / 前置依赖
- **Node.js 20+**
- **OpenAI Codex CLI** (signed in with ChatGPT Plus/Pro):
  ```bash
  npm install -g @openai/codex
  codex login
  ```
- **Google Antigravity CLI (`agy`)** (signed in with Google AI Pro/Workspace):
  - **Windows (PowerShell)**: `irm https://antigravity.google/cli/install.ps1 | iex`
  - **macOS / Linux**: `curl -fsSL https://antigravity.google/cli/install.sh | sh`
  - Run `agy` once to sign in via browser.

### 2. Install in OpenAI Codex (GPT) via GitHub Marketplace
```bash
codex plugin marketplace add XShuyeX/BiMo
codex plugin add bimo@bimo
```

### 3. Install in Google Antigravity via GitHub
```bash
agy plugin install https://github.com/XShuyeX/BiMo/tree/main/plugins/bimo
```
*(On Windows, if the Antigravity Desktop App is currently open and `agy plugin install` reports a directory `rename ... Access is denied` lock, close Antigravity first or run the zero-build shallow copy below:)*
```powershell
git clone --depth 1 https://github.com/XShuyeX/BiMo.git "$env:TEMP\BiMo"; node "$env:TEMP\BiMo\scripts\install-plugin.mjs"; Remove-Item -Recurse -Force "$env:TEMP\BiMo"
```

### 4. ChatGPT Desktop (Developer Mode)
See [chatgpt-desktop/SETUP.md](chatgpt-desktop/SETUP.md) and [chatgpt-desktop/mcp-config.json](chatgpt-desktop/mcp-config.json). Both Antigravity and ChatGPT/Codex share the same local configuration and quota cache at `~/.bimo/`.

---

## Development from Source / 源码开发与测试

```bash
git clone https://github.com/XShuyeX/BiMo.git
cd BiMo
npm install
npm run typecheck   # TypeScript strict check
npm run build       # Bundle plugins/bimo/dist/server.cjs & app.html
npm run test        # Unit tests + real stdio MCP E2E smoke test
npm run install:plugin
```

## Privacy & Local-First Design / 隐私说明

BiMo runs **100% locally** on your machine. It never stores or transmits API keys, never sends telemetry, and invokes only your local `codex` and `agy` CLI sessions using your existing subscriptions.

## License

[MIT](LICENSE)
