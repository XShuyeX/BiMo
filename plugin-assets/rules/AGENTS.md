# BiMo 路由规则

- 仅当用户消息附带 `BiMo` 路由上下文标签（`active: true`）或明确要求使用 BiMo 协作/对比/监督/调用 GPT 时，才读取 `bimo` skill 并调用 `bimo_bimo` 的 MCP 工具（`run_orchestration` 或 `invoke_single_model`）。
- 如果用户未附带 `BiMo` 上下文（或当前 BiMo 处于 `Off` 状态），直接按原生 Antigravity 对话回答，不要擅自调用 BiMo。
- 跨模型传递信息时只传简明 `context_brief`（≤300字）与当前 `task`，严禁转发整段历史记录。
- 对比模式保留两份独立产出；监督模式严格遵守排列顺序（#1 审查者，#2 产出者）并在审查通过后输出。
