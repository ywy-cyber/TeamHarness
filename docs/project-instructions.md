# Pi 工作区指令兼容

调用 `POST /api/sessions` 时传入 `{"instructions":["pi-context"]}`，从选定 profile 的工作区根目录读取第一份匹配的普通 Markdown 文件。文件名按 Pi 1.7.0 顺序匹配：`AGENTS.override.md` → `AGENTS.md` → `AGENTS.MD` → `CLAUDE.md` → `CLAUDE.MD`。

创建会话时把正文作为项目级指令追加到宿主系统提示词。会话使用创建时的内容快照。缺失全部候选、遇到符号链接、非普通文件或超过 10,000 字符时，创建失败并返回原因。`PROJECT.md` 和需确认的 `MEMORY.md` 可按原 API 一起使用。

此入口仅适用于调用者主动指定的单 Agent API 会话。查找止于工作区根目录。全局目录、父目录、Team 会话自动加载和 Pi 扩展运行时均超出本次兼容范围。项目指令按提示词发送至该 profile 的模型。请仅在明确允许将工作区指令提交给该模型时启用。

离线验收使用统一 CLI 的 `accept --stage all`。

本机对照依据为 Pi 1.7.0 的 `dist/core/resource-loader.js` 中的 `loadContextFileFromDir`，以及 OIA 的 `src/runtime/tests/leader-route.test.mjs` 中验证宿主策略与项目指令共同进入系统提示词的用例。
