# Security Policy

## Reporting a Vulnerability

If you discover a security or privacy issue in BiMo (such as permission escalation, unintended data exposure in MCP tool responses, or unsafe filesystem handling), please report it privately rather than opening a public issue:

- Use **GitHub Private Vulnerability Reporting** under the **Security** tab of `https://github.com/XShuyeX/BiMo`, or
- Contact the maintainer via GitHub `@XShuyeX`.

Please include steps to reproduce, the BiMo version, Windows version/build, and host application (Antigravity / Codex CLI / Codex Desktop).

## Security & Privacy Model (Windows Beta)

- **Permission Ceiling**: Saved user permissions (`read-only`, `workspace-write`, `auto-sandbox`, `full-access`, and `workingDir`) act as a hard server-side ceiling. Per-call `override_config` from models cannot escalate permissions, change `workingDir`, enable `saveHistory`, or re-enable `BiMo` while `Off`.
- **Stage Isolation**: Decision planning, supervision reviews, and parallel dual-executor `compare` runs execute in read-only mode even when the workspace ceiling is writable. Writable `split` runs sequentially to prevent concurrent file write collisions.
- **Fail-Closed Consensus & Supervision (`1–10` Review Rounds)**:
  - **Collaborate** exchanges compact JSON cards for up to `maxRounds` (`1–10`) mutual reviews and finishes early when both decision models return valid JSON with boolean `agreed: true` (`CONSENSUS`). Exhausting all `N` review rounds without mutual agreement returns `DISAGREEMENT` or `INVALID` with a structured divergence report (`approved: false`) and never advances to execution.
  - **Supervise** enforces `#1 Reviewer` gates across up to `maxRounds` (`1–10`) total review checks (always running pre-execution plan review before executors even when `maxRounds = 1`, and supporting executor rework when post-execution review budget remains). `parseReviewVerdict` strictly requires `verdict: "PASS"` AND string-array `issues: []`; if pre-exec fails, execution is halted (`approved: false`); if post-exec exhausts all review checks without `PASS`, output is returned with a full issues report (`approved: false`).
- **Windows Terminal Sandbox Caveat**: Per [Google Antigravity Sandbox docs](https://antigravity.google/docs/sandbox/), `agy --sandbox` OS-level terminal isolation requires **Windows 11 24H2 (build 26100) or later with the Aug 2026+ Windows update**. Older Windows builds (Windows 10 / Windows 11 23H2) lack native `agy` terminal sandboxing (`doctor` reports the exact OS build status).
- **Auth & Credential Hygiene**: `bimo doctor` checks Codex authentication exclusively via `codex login status` and `codex app-server` — it never directly opens or reads `~/.codex/auth.json`.
- **History Privacy**: Local run history persistence (`saveHistory`) is **off by default**. Saved history is partitioned by SHA-256 of the effective workspace (saved `workingDir`, host MCP root, or `cwd`), excluded from model-visible `structuredContent` (responses carry `configSanitized: true` so the UI never overwrites full local config), and deletion verifies removal on disk. Legacy `~/.bimo/history.jsonl` files from `v1.1.1` can be detected and manually removed from the History panel.
- **Process Argument Hygiene**: User prompts sent to Gemini (`agy`) and GPT (`codex`) are delivered via `stdin`, never in OS process command-line arguments.
