# BiMo — ChatGPT Desktop & OpenAI Codex Setup Guide

**BiMo** runs as a standard **MCP App (SEP-1865)** over local `stdio`. **Google Antigravity**, **ChatGPT Desktop**, and **OpenAI Codex** share the exact same local MCP server binary and persistent configuration file (`~/.bimo/config.json` / `%USERPROFILE%\.bimo\config.json`).

---

## Method A: OpenAI Codex CLI / Codex Desktop App (One-Command GitHub Marketplace)

Register BiMo directly from the GitHub plugin marketplace (no `npm install` or build needed):

```bash
codex plugin marketplace add XShuyeX/BiMo
codex plugin add bimo@bimo
```

Verify with:

```bash
codex plugin list
```

---

## Method B: ChatGPT Desktop (Developer Mode)

1. Sign in to **ChatGPT Desktop** with your ChatGPT Plus / Pro / Team account.
2. Open **Settings → Features** and enable **Developer mode**.
3. Open **Settings → MCP Servers / Connectors** and add a local `stdio` server (matching `mcp-config.json`):
   - **Name**: `bimo`
   - **Command**: `node`
   - **Args**: `<YOUR_HOME>/.gemini/config/plugins/bimo/dist/server.cjs`
     *(On Windows replace `<YOUR_HOME>` with e.g. `C:/Users/<YourUsername>`; on macOS/Linux replace with `/Users/<YourUsername>` or `/home/<YourUsername>`.)*
4. Ask ChatGPT to call **`open_panel`** to launch the interactive **BiMo** panel.

> **Note:** If your ChatGPT Desktop build restricts custom connectors to remote HTTPS URLs, use **Method A** above right away — it uses the exact same ChatGPT Plus subscription.

---

## Prerequisites Check

Ensure both subscriptions' CLIs are signed in:
- **GPT (`codex`)**: `npm install -g @openai/codex && codex login` (choose **Sign in with ChatGPT**)
- **Gemini (`agy`)**:
  - Windows PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex`
  - macOS / Linux: `curl -fsSL https://antigravity.google/cli/install.sh | sh`
  - Then run `agy` once to sign in with your Google AI Pro / Workspace account.

On Windows, run the included environment check script from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File ".\scripts\check-env.ps1"
```
