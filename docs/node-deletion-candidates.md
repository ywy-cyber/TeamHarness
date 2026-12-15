# Node 业务线删除候选清单（待主人确认，尚未删除）

生成时间：2026-12-15。依据：运行时 worker 入口（`pi-worker.mjs`、`context-worker.mjs`、`run-preflight.mjs`、`team-runtime-tool-gate/index.mjs`）与 Node 服务入口（`src/interfaces/http/server.mjs`、`src/interfaces/cli/main.mjs`）的静态 import 闭包。  
`run-preflight.mjs` 已移除对 `tests/accept.mjs` 的依赖（改为内联夹具配置），worker 运行时闭包因此从 67 个文件降为 43 个，并且不再包含 Node HTTP server 或 tests。

事实标准（主人已确认）：**功能与 Rust 重复的就删除；无法迁移且兼容运行必需的部分保留。** 本文件只列候选，**未删除任何文件**。

## 一、必须保留的 Node/Pi 运行时文件（43 个）

这些文件仍被 Pi worker / context worker / preflight 直接或间接引用；在替换为最小 worker 或 Rust 协议前不能删除：

```
src/application/agent-library.mjs
src/application/agent.mjs
src/application/api.mjs
src/application/command-parser.mjs
src/application/commands.mjs
src/application/context-history.mjs
src/application/ledger-tools.mjs
src/application/new-task-command.mjs
src/application/run-generation.mjs
src/application/runtime.mjs
src/application/team-runtime.mjs
src/application/team-service.mjs
src/domain/agent-registry.mjs
src/domain/harness-prompt.mjs
src/domain/membership.mjs
src/domain/tasks.mjs
src/domain/team-tool-policy.mjs
src/domain/team.mjs
src/infrastructure/compaction.mjs
src/infrastructure/config.mjs
src/infrastructure/context-log.mjs
src/infrastructure/ledger.mjs
src/infrastructure/permission-policy.mjs
src/infrastructure/pi.mjs
src/infrastructure/project-instructions.mjs
src/infrastructure/provider.mjs
src/infrastructure/reasoning.mjs
src/infrastructure/sqlite-command-receipts.mjs
src/infrastructure/sqlite-dispatch.mjs
src/infrastructure/sqlite-run-generation.mjs
src/infrastructure/store.mjs
src/infrastructure/tools.mjs
src/infrastructure/trace.mjs
src/prototypes/team-runtime-host/chat-tools.mjs
src/prototypes/team-runtime-host/context-worker.mjs
src/prototypes/team-runtime-host/context.mjs
src/prototypes/team-runtime-host/harness-system-prompt.mjs
src/prototypes/team-runtime-host/pi-worker.mjs
src/prototypes/team-runtime-host/prompt-prefixes.mjs
src/prototypes/team-runtime-host/provider-response-observer.mjs
src/prototypes/team-runtime-host/provider-settings.mjs
src/prototypes/team-runtime-host/run-preflight.mjs
src/prototypes/team-runtime-tool-gate/index.mjs
```

另有兼容必需的运行资源：`@earendil-works/pi-coding-agent@1.7.0` 及其依赖树、Node 可执行文件、前端静态构建工具链（仅重新构建前端时需要）、`scripts/rust-service.mjs` 服务启动包装（已用于正式 8765）。

## 二、Node 服务/CLI 的 server-only 闭包（34 个，第一批删除前快照）

这些文件只被 Node HTTP/CLI 入口引用，不被上面的 worker 闭包引用：

### 与 Rust 重复、第一批已删除（2026-12-15 主人确认）

- `src/interfaces/http/server.mjs`（Node HTTP 服务，已被 Rust serving 取代）
- `src/application/conversations.mjs`（Node 会话目录/应用管理，与 Rust 会话管理重复）
- `src/infrastructure/atomic-file.mjs`（仅被上述 Node server 路径使用，删除后可复核无引用）

同步修改：`src/interfaces/cli/main.mjs` 移除 `serve`、`agent` 与 Node 本地 `api` 运行时，保留 `config`/`accept`/`maintenance`/`workspace-role-preview` 与仅走 Rust HTTP 的 `api`。因 `tests/` 仍有脚本 import 已删除模块，这些测试当前已陈旧；按第一批确认范围先保留文件。

### 运维/兼容工具，建议保留或后续另案确认

- `src/interfaces/cli/main.mjs`（已移除 `serve`/`agent`/Node 本地 `api`；保留 `config`、`maintenance`、`workspace-role-preview`、`accept` 入口及仅走 Rust HTTP 的 `api`）
- `src/interfaces/cli/rust-http.mjs`、`src/interfaces/cli/workspace-role-operator.mjs`
- `src/application/workspace-role-broker.mjs`、`src/application/workspace-role-policy.mjs`
- `src/infrastructure/cutover-audit.mjs`、`src/infrastructure/maintenance.mjs`
- `src/prototypes/chat-admission-lane/index.mjs`
- `src/prototypes/root-markdown-transport/index.mjs`
- `src/prototypes/session-admission-entry/index.mjs`

### Node 测试脚本（非运行时）

`tests/accept.mjs` 及 `tests/` 下 20 个被 CLI accept 闭包引用的测试模块（`boundaries/cancel-generation/command-idempotency/control-ui/conversations/coordination/dispatch-recovery/entrypoints/execution/integration/maintenance/protocol-diagnostics/provider/recovery/routing/session-broadcast/static/trace/user-decisions/v2`）。  
建议先保留为回归资料，或由主人决定随 Node 线一起删除；它们不参与 Rust/worker 运行。

## 三、未被当前两个入口闭包引用的 Node 文件

全量扫描 `src/`、`tests/`、`scripts/` 后还有 112 个未被上述入口引用的 `.mjs` 文件，其中包含：

- 可明确删除的旧原型/校验脚本候选：`src/prototypes/team-runtime-host/member-tool-projection.mjs`（Rust 已替代）、`src/prototypes/team-runtime-host/provider-failure.mjs`、`src/prototypes/team-runtime-host/verify.mjs`、`src/prototypes/team-runtime-recovery/verify.mjs`、`src/prototypes/team-runtime-candidate/verify.mjs`、`src/prototypes/root-markdown-host/index.mjs`、`src/prototypes/root-markdown-helper/tests/protocol.mjs`；
- 运维/构建脚本（如 `scripts/build-cutover-package.mjs`、`cutover-preflight.mjs`、`verify-cutover-package.mjs`、`r6-observe.mjs`、`interactive-demo.mjs`、`generate-*-types.mjs`）；
- 大量 Node 测试与测试辅助脚本。

这些需要下一批逐项分类与主人确认，不能仅因“未引用”就直接删除。

## 四、第二批已执行（2026-12-15 主人确认）

主人选择：删除 13 个无运行时引用的旧原型/验证文件与 `scripts/interactive-demo.mjs`，从 CLI 移除已失效的 `accept`，**保留 `tests/` 目录作资料**。以下为执行记录：

### 1. 测试脚本

`tests/` 下仍有直接 import 第一批已删除模块的 35 个文件，以及依赖它们的 `tests/accept.mjs`；按主人选择保留，但当前已陈旧、不能直接运行。CLI 的 `accept` 入口已移除。

### 2. 已删除的旧原型/验证文件（13 个 + interactive-demo）

- `src/prototypes/chat-admission-lane/index.mjs`
- `src/prototypes/root-markdown-transport/index.mjs`
- `src/prototypes/session-admission-entry/index.mjs`
- `src/prototypes/root-markdown-host/index.mjs`
- `src/prototypes/root-markdown-helper/tests/protocol.mjs`
- `src/prototypes/team-runtime-host/member-tool-projection.mjs`
- `src/prototypes/team-runtime-host/provider-failure.mjs`
- `src/prototypes/team-runtime-host/verify.mjs`
- `src/prototypes/team-runtime-candidate/verify.mjs`
- `src/prototypes/team-runtime-recovery/verify.mjs`
- `src/application/workspace-role-serve.mjs`
- `src/application/workspace-role-broker.mjs`
- `src/application/workspace-role-policy.mjs`
- `scripts/interactive-demo.mjs`

Node 运维脚本（`scripts/cutover-preflight.mjs`、`build-cutover-package.mjs`、`verify-cutover-package.mjs`、`r6-observe.mjs`、`generate-*.mjs`）与 43 个 worker 必需依赖保留。

## 五、当前执行状态

- 2026-12-15 主人确认第一批删除后，已删除 `src/interfaces/http/server.mjs`、`src/application/conversations.mjs`、`src/infrastructure/atomic-file.mjs`；
- 2026-12-15 主人确认第二批删除后，已删除第四部分的 13 个旧原型/验证文件和 `scripts/interactive-demo.mjs`；`src/interfaces/cli/main.mjs` 已移除 `serve`/`agent`/Node 本地 `api`/`accept`，保留 `config`、`maintenance`、`workspace-role-preview` 与 Rust HTTP `api`；
- `tests/` 目录按主人选择保留，但已因引用已删除模块而陈旧、不能直接运行；
- 43 个 worker 必需文件、Node 运维脚本当前保留；
- 删除后复测：CLI help/config/Rust HTTP api 正常，`accept` 与 `serve` 返回未知命令；隔离服务真实聊天回复 `post-delete ok`、context 200；正式 8765 保持 PID 14876 运行；
- 未提交、未推送。

前两批已于 2026-12-15 经主人确认并执行。后续（`tests/` 陈旧测试、Node 运维脚本，以及进一步缩减 worker 依赖）需重新列清单并经主人确认后再删。
