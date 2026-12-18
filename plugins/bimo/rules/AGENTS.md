# BiMo 路由规则

- 仅当用户消息附带 `BiMo` 路由上下文标签（`active: true`）或明确要求使用 BiMo 协作/对比/监督/接力/调用 GPT 时，才读取 `bimo` skill 并调用 `bimo_bimo` 的 MCP 工具（`run_orchestration` 或 `invoke_single_model`）。
- 如果用户未附带 `BiMo` 上下文（或当前 BiMo 处于 `Off` 状态），直接按原生 Antigravity 对话回答，不要擅自调用 BiMo。
- 跨模型传递信息时只传简明 `context_brief`（≤300字，服务端上限 300 字符）与当前 `task`，严禁转发整段历史记录。
- **v2.0.0 Native Relay Orchestrator（不设固定轮次上限）**：
  - **单模型 Orchestrator (`Single 1→1`)**：任意模型组合（GPT↔GPT / Gemini↔Gemini / 跨模型）采用规划↔执行动态接力（`EXECUTE / HANDBACK / DONE / NEED_USER`），直至完成。
  - **双模型 Orchestrator (`Dual`)**：支持按提示词自动选用 **Collaborate (`A+B ↔ C`)**、**Compare (`A↔a || B↔b`)** 或 **Supervise (`A 👁 B↔b`)**，三种模式分别独立配置模型且不设轮次上限，受 `Max calls`、`Minutes`、可选 `Quota floor`、`Stop`、重复报错熔断与中途插话（`Interject`）保护。
- 当面板开启 `Lock routing`（默认开启）时，模型侧工具调用不可覆盖用户锁定的拓扑、模式、模型组合与权限上限。
