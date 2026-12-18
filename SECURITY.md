# Security Policy

## Reporting a Vulnerability

If you discover a security or privacy issue in BiMo (such as permission escalation, unintended data exposure in MCP tool responses, or unsafe filesystem handling), please report it privately rather than opening a public issue:

- Use **GitHub Private Vulnerability Reporting** under the **Security** tab of `https://github.com/XShuyeX/BiMo`, or
- Contact the maintainer via GitHub `@XShuyeX`.

Please include steps to reproduce, the BiMo version, Windows version/build, and host application (Antigravity / Codex CLI / Codex Desktop).

## Windows 1.4 precautions

- Only use trusted local hosts that enforce app-only visibility and expose private tool metadata to the panel. A raw MCP client has access to panel operations. Do not expose this stdio server through a public bridge.
- Run limits and approval state are local to one server. The snapshot excludes ignored and untracked project files, Git history and remotes. It is a staging directory, not an OS security boundary. CLI sandbox availability, permissions, network access, path references and external side effects remain relevant. Do not approve untrusted tasks. Undo covers only the applied text patch and requires unchanged files. A crash may leave a temporary copy under %TEMP%.
- Windows DPAPI uses CurrentUser. Applications under the same account may decrypt data. Workspace policies, review criteria, presets, settings, reports and quota cache are outside history encryption. Do not put secrets there. Old plaintext files stay readable until explicitly migrated, rewritten or cleared. Keep a backup before migrating.
- A hash verifies integrity against an expected digest. Inspect Authenticode separately to establish publisher identity.

## Security & Privacy Model (Windows Beta)

- **Permission Ceiling & Routing Lock**: Saved user permissions (`read-only`, `workspace-write`, `auto-sandbox`, `full-access`, and `workingDir`) act as a hard server-side ceiling. With `lockOrchestration: true` (`Lock routing`, **enabled by default**), model tool calls also cannot alter topology (`single` / `dual`), dual routing selection, per-mode model slots, or aliases — and callers can never enable `saveHistory` or re-enable `BiMo` while `Off`. If `config.json` is unreadable or corrupted, BiMo fails closed to `active: false`.
- **Stage Isolation & Safety Fuses (`v2.0.0` Native Relay)**: Planner, joint-decision, supervisor, and unified-editor/consistency turns always run in read-only mode even when the workspace ceiling is writable. Dual **Compare** forces read-only isolation on both `A↔a` and `B↔b` branches when a writable workspace is configured so parallel branches never race on files. Unbounded relay loops are bounded by **Max calls** (`1–100`, default `24`), **Minutes** timeout, optional **Quota floor** (`0` unlimited default, quick `10%`/`20%`/`30%` presets), manual **Stop**, **Mid-run Interject**, and the repeated-identical-blocker circuit breaker (`repeatLimit`).
- **Fail-Closed Consensus & Supervision**:
  - **Collaborate (`A + B ↔ C`)** synthesizes a unified candidate proposal (`proposalId`) and requires both decision models to confirm that exact `proposalId` with boolean `agreed: true`, non-empty content, and zero `requiredChanges` / plan edits before dispatching to single executor `C` or accepting final output.
  - **Supervise (`A 👁 B↔b`)** requires `A` to inspect `B↔b`'s completed output and strictly return `PASS` before approval (`parseStructuredReviewVerdict` checks string arrays & `unverifiedClaims`).
- **Windows Terminal Sandbox Caveat & Reporting**: Per [Google Antigravity Sandbox docs](https://antigravity.google/docs/sandbox/), `agy --sandbox` OS-level terminal isolation requires **Windows 11 24H2 (build 26100) or later with the Aug 2026+ Windows update**. `doctor` separates OS-level `compatible` / `unknown` / `unsupported` from live runtime `verified` so unsupported hosts never claim OS isolation is enforced.
- **Auth & Credential Hygiene**: `bimo doctor` checks Codex authentication exclusively via `codex login status` and `codex app-server` — it never directly opens or reads `~/.codex/auth.json`.
- **Quality Controls & Consistency Fail-Safe (`v1.5.0`)**: Post-execution review (`Verify output`) and unified editing (`Unify output`) + pre/post-edit consistency checks (`Verify consistency`) run in **read-only** mode even when workspace write permissions are enabled. If post-edit consistency checks fail or return invalid JSON after repair, BiMo fails safe to the verified pre-edit deliverable rather than shipping unverified claims. Aggregate quality metrics (`quality-metrics-<workspaceHash>.json`) store integer counters and model latency totals only — zero prompts, responses, or local file paths.
- **History Privacy**: Local run history persistence (`saveHistory`) is **off by default**. Saved history uses DPAPI-protected files (new writes) with locks partitioned by SHA-256 of the effective workspace (saved `workingDir`, unique/sorted host MCP roots, or `cwd`), excluded from model-visible `structuredContent` (`configSanitized: true`). `app_clear_history` enforces explicit `'current' | 'legacy' | 'all'` scopes (`Clear` touches only the current workspace; `Clear legacy` removes only legacy `~/.bimo/history.jsonl`).
- **Ownership-Guarded Uninstall & Archive Integrity**: `install` writes a `.bimo-managed.json` ownership marker and rejects unsafe targets (home, drive root, system folders, or overlapping backup directories); `uninstall` deletes only BiMo-managed files. Release updates verify SHA-256 hashes over the full `bimo-vX.Y.Z.zip` package before extracting.
- **Process Argument Hygiene**: User prompts sent to Gemini (`agy`) and GPT (`codex`) are delivered via `stdin`, never in OS process command-line arguments.
