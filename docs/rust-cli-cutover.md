# R5/R6：CLI 与兼容 API 切流入口

按 [迁移门](rust-migration.md#切流门和-node-退役门)、[README](../README.md#api) 和 [对外契约](API.md) 盘点。下表区分生产写权、停机运维和开发工具；不是 Node 退役清单。

| 正式入口 | 当前路径与切换条件 |
|---|---|
| `help`、`config`、`accept` | 可暂留 Node：帮助和配置不打开运行库；验收仅用合成库。若修改运行入口，公开帮助须同步。 |
| `workspace-role-preview` | 可暂留 Node 操作员桥接：显式授权、FD 和确认；不等于给工作台开放文件绑定。 |
| `maintenance cutover-audit` | 可暂留 Node：仅在旧写者退出且 checkpoint 后，只读审计默认库与全部保存库。 |
| `maintenance remove-baizhi-browser-smoke` | 可暂留 Node：预览与明确 `--apply` 分离；后者是停机维护写者，须走独占窗口，不能与运行写者重叠。 |
| `serve` | 必须由 launcher 把运行写权交给 Rust；Node 在监听后恢复派发，旧入口只作停机核对与获批回退。离线 `serve-operations` 不替代在线派发。 |
| `agent --file … --prompt … [--session …]` | 直接构造 Node Runtime、执行 `prompt` 并接管 `SIGINT`，不经过服务。生产切换前须接唯一运行宿主并验退出码/停止，或明确停用生产调用；不能把 Pi worker 留用解释为准许旧 `agent` 直接执行。 |
| `api --method … --path … [--input …/--body …] [--db …]` | 当前是进程内 Node `Store` 和应用，不是 HTTP 客户端，甚至 `GET` 会初始化库。生产用法须通过唯一宿主；要保留参数、输入、JSON/退出码，或先明确退役相应用法。直接打开 SQLite 的 Node 模式只可用于隔离基线和经批准的回退。候选的 `api SEAL GET PATH` 仅读封存副本，不是此入口的替代。 |

## HTTP 兼容面

| 路由 | 当前候选边界与切换要求 |
|---|---|
| `/api/v2/state`、`trace`、`view`；默认与 `/conversations/:id` 下对应入口 | 候选已实现这些路由；仍需按具体工件验证输出和会话隔离。 |
| `/api/v2/chat`、`run`、`stop`、`runtime/stop` | 运行入口必须交 Rust；已知模式差异按独立运行专项验收，不能用 CLI 封存读取或离线运维绿灯代替。 |
| `/api/v2/conversations`、`agents/:id/{role,settings}`、会话 `permission`、`/api/v2/agent-library` | 区分目录、角色/权限/库和 Agent 设置。冻结 G114/G115 有前几类运维能力，但 `settings` 需单独核对；不能把 `role` 当作 `settings` 的兼容替代。 |
| `/api/v2/roster`、`tasks`、`events`、`messages`；含文档化的任务/事项兼容写 | G114/G115 运行 handler 没有这些独立业务路由；不能用 `state`、`view` 或聊天原语默认替代。须兼容或由负责人确认停用并清查调用方。 |
| 旧 `/api/config`、`ready`、`tasks`、`sessions`、`team` | 冻结候选运行 handler 未接这些旧前缀。旧任务的执行、讨论、控制，旧会话的创建、执行、停止、reconcile，以及旧 Team 的打开、应答、裁决和用户发言，都不能留一个同库 Node 后门；要么由 Rust 服务兼容，要么显式停用并清查 CLI、脚本和历史 Web。只读旧路由也应验证响应或明确退役。 |

## 可重放的阻断证据

```sh
RUST_CUTOVER_HTTP="$PWD/tmp/g105-target/debug/teamharness-r5-sealed-api" \
  node --test tests/rust-cli-cutover.test.mjs
```

测试固定旧行为，而不是放行测试：全新合成路径上 `config` 不建库，直接 `api GET /api/sessions` 却建库；不启 launcher 就能用旧 `api POST /api/sessions` 落盘并从另一 CLI 进程读回。G114/G115 工件以同样的正式 `api`/`agent` 参数调用返回非零 `usage`，不改 fixture。未启动服务、未运行 Agent；未把该探针当作逐路由 HTTP 验收，也未测试同库并行写。

## 显式 Rust HTTP 客户端

```sh
HARNESS_RUNTIME_MODE=rust-http HARNESS_RUST_HTTP_ORIGIN=http://127.0.0.1:59352 \
  node src/interfaces/cli/main.mjs api --method GET --path /api/v2/state
```

此模式不打开 Node `Store`、不启动 Runtime，也不在失败时回退。`api` 保留请求方法、路径、`--body` 或 `--input`，成功输出 JSON，业务错误保留 `{error,message}` 并退出 `1`。宿主负责库和配置，客户端拒绝 `--db`、`--file`、`--profile`。未接的 HTTP 路由沿用宿主的拒绝；`agent`、`serve` 此时显式拒绝，服务须由 launcher 启动 Rust。传输失败不重试；写入若未收到完整响应，须先核对是否已提交。

此开关是**调用方的显式选择**，不更改当前部署默认值；未设置或 `HARNESS_RUNTIME_MODE=node` 仍走旧 CLI。切换时须给所有线上 CLI 调用配同一 Rust 模式和经 launcher 核验的回环监听者，停止旧写者；客户端的回环地址不是进程认证，也不是数据库锁。`maintenance`、`config`、`accept` 和 `workspace-role-preview` 独立于运行模式；有写入的维护仍需停机和明确批准。回退只在 Rust 完全退出并释放写权后重新选择 Node。

```sh
RUST_CLI_TEST_BIN_DIR="$PWD/tmp/g105-target/debug" RUST_CLI_TEST_PORT=59352 \
  node --test tests/rust-cli-http.test.mjs
```

端口须为未用的高位端口，相邻端口也留空。测试复用隔离 launcher 和真实 Rust 运维候选；CLI 子进程无文件写权限，验证默认/保存会话 GET、POST 持久化后的读回、业务错误、未接旧路由和停服失败。这不是在线 `agent`/Pi 或历史 API 全量兼容验收。
