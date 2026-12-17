# BiMo — OpenAI Codex & ChatGPT Desktop Setup Guide (Windows Beta)

**BiMo** runs as a **SEP-1865 MCP App** over local `stdio`. **Google Antigravity** and **OpenAI Codex CLI / Codex Desktop App** share the exact same local MCP server binary and configuration under `%USERPROFILE%\.bimo\`.

---

## Method A: OpenAI Codex CLI / Codex Desktop App (Recommended — Two-Step Installation)

Codex supports local `stdio` MCP servers natively through its plugin marketplace. Run these two commands in PowerShell:

```powershell
codex plugin marketplace add XShuyeX/BiMo
codex plugin add bimo@bimo
```

Verify installation and check live authentication status:

```powershell
codex plugin list
codex login status
```

> **Billing note**: Use **Sign in with ChatGPT** (`codex login`) if you intend to use your ChatGPT Plus/Pro subscription rather than a pay-as-you-go OpenAI API key. Run `node bin/bimo.mjs doctor` from the BiMo repo to verify auth mode.

---

## Method B: ChatGPT Desktop App (Important Limitation)

Standard ChatGPT custom MCP connectors in ChatGPT Desktop use **remote HTTPS MCP endpoints**, whereas BiMo's plugin server executes local `codex` and `agy` CLI processes over local **`stdio`**:
- Local `stdio` MCP servers are **not supported directly** as custom connectors in standard ChatGPT Desktop builds.
- If you want the interactive BiMo control panel with your ChatGPT Plus subscription on Windows, use **Codex Desktop / Codex CLI (Method A)** or **Google Antigravity**.

If you deploy your own authenticated local-to-HTTPS MCP bridge, point it to the standalone bundle built by:

```powershell
node scripts/install-plugin.mjs
```

Which installs `plugins/bimo/dist/server.cjs` under `%USERPROFILE%\.gemini\config\plugins\bimo\dist\server.cjs`.

---

## Prerequisites Check (Windows)

Ensure **Node.js 20+** and both CLIs are installed and signed in:
- **GPT (`codex`)**: `npm install -g @openai/codex`, then `codex login` (choose **Sign in with ChatGPT**)
- **Gemini (`agy >= 1.5.22`)**: `irm https://antigravity.google/cli/install.ps1 | iex`, then run `agy` once to complete browser sign-in.

Run BiMo's Windows diagnostic command from the repository root (`0` = ready, `3` = missing Node 20+ / CLI, `4` = sign-in required):

```powershell
node bin/bimo.mjs doctor
```
