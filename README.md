<p align="center">
  <img src="plugin-assets/assets/logo.svg" width="88" height="88" alt="BiMo Logo" />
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

## Quick Start / 快速安装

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

### 2. Clone, Build & Install Plugin / 克隆、构建并安装
```bash
git clone https://github.com/XShuyeX/BiMo.git
cd BiMo
npm install
npm run setup
```

`npm run setup` bundles the MCP server (`dist/server.cjs`) + single-file HTML panel (`dist/app.html`), installs the Antigravity plugin to `~/.gemini/config/plugins/bimo`, and prints the exact path and `codex mcp add` command for your machine.

---

## Host Setup / 各端接入方式

### Google Antigravity
1. Run `npm run setup` (installs directly into `~/.gemini/config/plugins/bimo`).
2. Refresh or restart Antigravity if the Plugins list hasn't picked up the new directory yet.
3. Open **BiMo** from the side pane `+` menu, sidebar, or ask the agent to open `BiMo`.
4. Use the top-left **`Active` / `Off`** pill to control whether native composer messages route through BiMo.

### ChatGPT Desktop & OpenAI Codex
See [chatgpt-desktop/SETUP.md](chatgpt-desktop/SETUP.md) and [chatgpt-desktop/mcp-config.json](chatgpt-desktop/mcp-config.json):
- **Codex CLI / Codex Desktop App** (one command):
  ```bash
  codex mcp add bimo -- node "<YOUR_HOME>/.gemini/config/plugins/bimo/dist/server.cjs"
  ```
- **ChatGPT Desktop (Developer Mode)**: Settings → Features → Developer mode → MCP Servers → add local `stdio` server pointing to `node` + `<YOUR_HOME>/.gemini/config/plugins/bimo/dist/server.cjs`.

Both Antigravity and ChatGPT/Codex share the same local configuration and quota cache at `~/.bimo/`.

---

## Development & Verification / 开发与测试

```bash
npm run typecheck   # TypeScript strict check
npm run build       # Bundle server.cjs & single-file app.html
npm run test        # Unit tests + real stdio MCP E2E smoke test
```

## Privacy & Local-First Design / 隐私说明

BiMo runs **100% locally** on your machine. It never stores or transmits API keys, never sends telemetry, and invokes only your local `codex` and `agy` CLI sessions using your existing subscriptions.

## License

[MIT](LICENSE)
