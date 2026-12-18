# BiMo 路由规则

1. **防递归护栏（最高优先级）**：若当前提示词包含 `[BIMO_WORKER_SUBCALL]`，说明你正是 BiMo 调起的底层执行模型，**严禁调用任何 BiMo MCP 工具**，请直接回答任务。
2. **控制台管理**：当用户要求打开/关闭 BiMo 面板、查看 5 小时/周额度或修改模型/档位/权限时，调用 `open_panel`。
3. **Active 强制全量路由（无需 `@BiMo` 或触发词）**：每轮收到任意用户请求（即使是“你是什么模型”、简单算术或闲聊）时，先调用 `get_active_config` 检查状态：
   - 若返回 `active: true`（`mustDelegate: true`）：**无论 Orchestrator 是关闭（常态单模型切换，如 `Gemini 4 Neon` / `GPT-6.3 Astra`）还是开启（`Single 1→1` / `Dual Collaborate / Compare / Supervise`）**，均**严禁宿主模型直接回答**，必须立即调用 `run_orchestration`（仅传当前 `task` 与 ≤300 字符 `context_brief`，首次对话可省略）并将 BiMo 返回的结果忠实交付给用户。
   - 若返回 `active: false`（`mustDelegate: false`）：直接由当前宿主原生模型回答，不要调用 `run_orchestration`。
- **v2.0+ Native Relay Orchestrator**：支持任意模型交叉/同源动态接力（`EXECUTE / HANDBACK / DONE / NEED_USER`）与 Dual 四路由（`Auto / Collaborate A+B↔C / Compare A↔a||B↔b / Supervise A 👁 B↔b`），受 `Max calls`、`Minutes`、可选 `Quota floor`、`Stop`、重复阻塞熔断与中途插话（`Interject`）保护。
- 当面板开启 `Lock routing`（默认开启）时，模型侧工具调用不可覆盖用户锁定的拓扑、模式、模型组合与权限上限。
