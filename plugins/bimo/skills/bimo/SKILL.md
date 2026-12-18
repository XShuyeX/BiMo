---
name: bimo
description: >-
  Use BiMo 控制台 (GPT Plus via codex + Gemini Pro via agy) for single-model
  switching, multi-model Orchestrator collaboration/comparison/supervision
  (decision: Astra/Sol + Neon/Carbon; execution: Astra/Sol/Terra/Luna +
  Neon/Carbon/Hydrogen), model permission controls, and viewing 5-hour/weekly
  quotas for both subscriptions.
---

# BiMo 双模型协作指南

## 何时调用

- 用户要求**打开 BiMo 控制台**、查看两份订阅的 **5 小时 / 周额度**、调整模型/档位或**模型权限设置**时：调用 MCP 工具 `bimo_bimo` 的 `open_panel`。
- 仅当用户消息附带了 `BiMo` 路由上下文（且不是 `BiMo: Off`）或用户明确要求使用 BiMo 协作/对比/监督/接力时：
  1. 先调用 `get_active_config` 确认 `active === true` 以及当前模型、档位与权限配置。若 `active === false`，直接走原生对话，不要调用 `run_orchestration`。
  2. 将当前聊天精简为 **≤300 字的 `context_brief`**（绝不传递冗长整段历史），连同当前 `task` 传给 `run_orchestration`。
  3. BiMo 2.0.0 支持 **Single (`1→1` 任意模型互调动态接力)** 与 **Dual (`Auto` 根据提示词自动路由 `Collaborate A+B↔C` / `Compare A↔a vs B↔b` / `Supervise A 👁 B↔b`)**，全部不设固定轮次上限并支持运行中 `Interject` 中途插话。

## 降级协同原则

若某侧 CLI 暂时不可用而用户在 Antigravity 内需要完成双模型协作：
- GPT 侧通过 `invoke_single_model(provider="gpt", ...)` 调用本地 `codex`（遵循当前权限设置）。
- Gemini 侧由当前 Antigravity 宿主按约定模式对等完成（协作卡片融合 / 对比双份独立输出 / 监督按 `#1` 审查 `#2` 产出）。
