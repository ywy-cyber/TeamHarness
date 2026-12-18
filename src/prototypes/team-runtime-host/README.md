# 会话运行宿主

Rust 宿主维护会话成员、派发队列、消息和工具执行。`src/goals.rs` 处理目标调度，`src/questions.rs` 处理提问和答复，`src/chat_tools.rs` 在提交工具结果前校验身份、运行代次和消息格式。

`pi-worker.mjs` 执行模型轮；`context.mjs` 读取当前成员的上下文。模型可见的消息工具由 `ledger-tool-definitions.mjs` 定义，文件工具及错误提示见 `chat-tools.mjs`。修改工具契约时同时检查 Rust、Pi、提示词、网页和测试夹具。

入口：[工具协议](../../../docs/tools.md) · [运行时边界](../../../docs/runtime-boundaries.md) · [验收](../../../README.md#验收)。
