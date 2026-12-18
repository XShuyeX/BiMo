# BiMo 路由规则

- 仅当用户消息附带 `BiMo` 路由上下文标签（`active: true`）或明确要求使用 BiMo 协作/对比/监督/调用 GPT 时，才读取 `bimo` skill 并调用 `bimo_bimo` 的 MCP 工具（`run_orchestration` 或 `invoke_single_model`）。
- 如果用户未附带 `BiMo` 上下文（或当前 BiMo 处于 `Off` 状态），直接按原生 Antigravity 对话回答，不要擅自调用 BiMo。
- 跨模型传递信息时只传简明 `context_brief`（≤300字，服务端上限 300 字符）与当前 `task`，严禁转发整段历史记录。
- 协作模式按 `maxRounds`（1–10 次审核轮次）进行双方互审：先将双方提案综合为单一候选方案 `proposalId`，规定次数内双方同时确认同一 `proposalId` 且 `agreed: true` 即提前输出共识成果（`CONSENSUS`）；耗尽轮次仍未统一则输出分歧报告（`DISAGREEMENT` / `INVALID`）并阻止进入执行层。
- 对比模式保留两份独立产出；监督模式严格遵守排列顺序（#1 审查者，#2 产出者）并按 `maxRounds`（1–10 次审查次数，含执行模型时最低 `2` 次）进行预审与执行后终审返工，规定次数内审查通过即输出，耗尽仍未满意也输出结果并附问题报告。
- 当面板开启 `Lock routing`（默认开启）时，模型侧工具调用不可覆盖用户锁定的编排模式、模型组合、轮次与权限上限。
- v1.5.0 质量门控：启用的 `Role prompts`、输出风格与质量准则会同步发给主创、执行与审核节点；`Collaborate` 与单决策执行完成后可经 `Final output review` 与 `Unified editor` + `Verify consistency` 消除夸大结论及机械拼接，仅阻塞级问题（`blockers` / `unverifiedClaims`）触发返工。
