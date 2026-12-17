# Security Policy

## Reporting a Vulnerability

If you discover a security or privacy issue in BiMo (such as permission escalation, unintended data exposure in MCP tool responses, or unsafe filesystem handling), please report it privately rather than opening a public issue:

- Use **GitHub Private Vulnerability Reporting** under the **Security** tab of `https://github.com/XShuyeX/BiMo`, or
- Contact the maintainer via GitHub `@XShuyeX`.

Please include steps to reproduce, the BiMo version, Windows version, and host application (Antigravity / Codex CLI / Codex Desktop).

## Security & Privacy Model (Windows Beta)

- **Permission Ceiling**: Saved user permissions (`read-only`, `workspace-write`, `auto-sandbox`, `full-access`, and `workingDir`) act as a hard server-side ceiling. Per-call `override_config` from models cannot escalate permissions, change `workingDir`, enable `saveHistory`, or re-enable `BiMo` while `Off`.
- **Stage Isolation**: Decision planning, supervision reviews, and parallel dual-executor `compare` runs execute in read-only mode even when the workspace ceiling is writable. Writable `split` runs sequentially to prevent concurrent file write collisions.
- **Fail-Closed Supervision & CLI Execution**: Non-zero CLI exits, empty outputs, missing review JSON, or any review verdict other than strict `"PASS"` with zero issues never auto-pass or advance to execution.
- **History Privacy**: Local run history persistence (`saveHistory`) is **off by default**. When enabled, records are isolated per workspace SHA-256 hash (`~/.bimo/history-<hash>.jsonl`) and are only returned via UI-only `app_*` tools, excluded from model-visible `structuredContent`.
- **Process Argument Hygiene**: User prompts sent to Gemini (`agy`) and GPT (`codex`) are delivered via `stdin`, never in OS process command-line arguments.
