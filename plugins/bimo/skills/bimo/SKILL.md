---
name: bimo
description: >-
  Use BiMo 控制台 (GPT Plus via codex + Gemini Pro via agy) for single-model
  switching, multi-model Orchestrator collaboration/comparison/supervision
  (decision: Astra/Sol + Neon/Carbon; execution: Astra/Sol/Terra/Luna +
  Neon/Carbon/Hydrogen), model permission controls, and viewing 5-hour/weekly
  quotas for both subscriptions.
---

# BiMo 双模型路由与协作指南

## 何时调用

1. **防递归例外**：若当前提示词包含 `[BIMO_WORKER_SUBCALL]`，你是 BiMo 调起的底层执行模型，**不要调用任何 BiMo MCP 工具**，直接回答任务。
2. **面板操作**：用户要求**打开 BiMo 控制台**、查看两份订阅的 **5 小时 / 周额度**、切换模型/档位或**模型权限设置**时，调用 MCP 工具 `open_panel`。
3. **Active 自动全量委派（无需 `@BiMo` 或口令）**：收到正常用户问题时先调用 `get_active_config`：
   - 当 `active === true`（`mustDelegate === true`）：**无论是 Orchestrator 关闭（常态单模型，如 `Gemini 4 Neon`）还是 Orchestrator 开启（Single `1→1` / Dual）**，都必须将 `task`（及最多 300 字符的 `context_brief`）交给 `run_orchestration` 执行，并将 BiMo 的交付结果忠实转达给用户，绝不绕过 BiMo 直接作答。
   - 当 `active === false`（`mustDelegate === false`）：直接按宿主原生对话回答，不要调用 `run_orchestration`。

## 降级协同原则

若某侧 CLI 暂时不可用且用户明确需要降级协作：
- GPT 侧可通过 `invoke_single_model(provider="gpt", ...)` 调用本地 `codex`（受面板权限与 `Lock routing` 约束）。
- Gemini 侧由当前 Antigravity 宿主按约定模式对等完成。
