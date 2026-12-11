# Rust 宿主里的运行轨迹（runtime_trace）

> 目的：把现役 Node 的「运行轨迹」行为补进 Rust 候选，让前端「运行轨迹」页签在切流后
> 仍能读到 run / step / 错误码。只写 `src/prototypes/**`、`tests/` 新增、`docs/` 新增；
> `src/application/**`、`src/infrastructure/**`、`src/domain/**`、`src/interfaces/**`
> （`src/interfaces/web/**` 除外）未改。
>
> 本文的“行为”来自两份现役实现：`src/infrastructure/trace.mjs`（表、行语义、错误码、
> 游标）与 `src/infrastructure/config.mjs`（脱敏）。

## 1. 表结构（与 Node 完全一致）

Node 在首次写轨迹前执行：

```sql
CREATE TABLE IF NOT EXISTS runtime_trace (
  seq   INTEGER PRIMARY KEY AUTOINCREMENT,
  event TEXT NOT NULL
);
-- records 表里再写一条版本标记
INSERT INTO records(key, value) VALUES ('runtime-trace:version', '1');
```

Rust 宿主启动时做同样两件事（`trace::ensure_schema`，`INSERT … ON CONFLICT DO NOTHING`），
所以：

- 隔离库/切流库上即使原本没有 `runtime_trace`，宿主启动后也会有；
- 既有读投影 `/api/v2/trace` 要求的 `runtime-trace:version = 1` 由 Rust 负责落地；
- 重复启动不会新增第二条版本记录，也不会重写既有行。

`event` 是 JSON 对象，字段集由 `contracts/trace.schema.json` 固定（`additionalProperties:false`）：

| 字段 | 类型 | 语义 |
|---|---|---|
| `seq` | integer ≥1 | 行号，读取时由接口补进事件对象（库内 JSON 不含 `seq`） |
| `run_id` | string | 一次运行（run）的因果根；同一次运行的所有行相同 |
| `step_id` | string | 本行步骤 id；根行的 `step_id == run_id` |
| `parent_step_id` | string \| null | 根行为 `null`；工具步骤指向所在 run 的 `step_id` |
| `agent_id` | string \| null | Agent 名，走标识符白名单，不含资格时为 `null` |
| `kind` | enum | `run_started` / `run_finished` / `run_failed` / `run_cancelled` / `tool_started` / `tool_finished` / `tool_failed` |
| `at` | integer ≥0 | Unix 毫秒 |
| `code` | enum（可选） | 失败码，见第 5 节 |
| `tool_name` | string（可选） | 工具名，走标识符白名单，不含资格时整个字段省略 |

行内**不写**消息正文、工具参数、工具结果、错误文本、时间线之外的任何自由文本。

## 2. 行类型与写入时机

Rust 宿主一次派发（dispatch）就是一次 run：

| 行 | 何时写 | 落点 |
|---|---|---|
| `run_started` | worker 成功启动后、向控制面报 `started` 之前 | `main.rs::start_worker` |
| `tool_started` | 收到 worker 的 `tool_request`、执行工具之前 | `main.rs::worker_tool` |
| `tool_finished` | 工具成功返回后 | `main.rs::worker_tool` |
| `tool_failed` | 工具返回错误后（携带分类码） | `main.rs::worker_tool` |
| `run_finished` | 派发成功收尾（`finish_projected`、恢复收尾） | `main.rs::finish_projected` / `reap` |
| `run_failed` | 已知失败收尾（`finish_failed`）或供应商 401（`finish_unauthorized`） | `main.rs::finish_failed` / `finish_unauthorized` |
| `run_cancelled` | `stop`/换档/代次推进取消 worker（`user_cancelled`）；进程非成功退出且无已知失败（`unknown_outcome`） | `main.rs::cancel_workers` / `reap` |

终态行与派发状态变更写在同一个 `BEGIN IMMEDIATE` 事务里，避免“派发已 finished、轨迹没有收尾行”。
`run_started` 在子进程登记之后写；若写轨迹失败，宿主退出并 `Drop` 杀掉刚启动的 worker。
宿主启动时 G55 恢复重新认领的派发也会重走 `start_worker`，因此会新开一个 run（新 `run_id` /
新 `run_started`）；这是“新一次尝试”，不会重复写旧 run 的行。

与 Node 一致，终态工具（`stop_working`）本身也是一次工具调用，因此正常一轮的典型序列是：

```
run_started → tool_started → tool_finished → … → tool_started → tool_finished(终态工具) → run_finished
```

## 3. 因果 ID 与游标

- `run_id`：若该派发绑定的会话是首次运行（库里还没有该 `run_id` 的轨迹行），取会话 id；
  否则新开一个 UUID v4（用 SQLite `randomblob(16)` 生成，不引入新依赖）。这与 Node
  `runEvent(current.execution_pid || current.events.length ? randomUUID() : id, …)` 的意图一致。
- 工具步骤：每次调用新生成 UUID v4 作为 `step_id`；`parent_step_id = run_id`；
  同一调用的开始/结束行共用同一个 `step_id`。
- 根行：`step_id = run_id`、`parent_step_id = null`。
- `seq` 由 `AUTOINCREMENT` 单调递增；读接口游标就是本页最后一个 `seq`：
  - `GET /api/v2/trace?after=N&limit=M`：返回 `seq > N` 的前 M 条；
  - `GET /api/v2/trace?recent=1&limit=M`：返回最后 M 条（正序）；
  - `limit` 缺省 100、上限 200；`next_cursor = 最后一行的 seq`，空页回落到 `after`。
  读投影在 `src/prototypes/r5-sealed-api/src/main.rs::trace`，本次未改。

## 4. 脱敏：沿用的 Node 规则

Rust 没有复制 Node 的存储层，但逐条沿用了下面四个口径：

1. **标识符白名单（`trace.mjs`）**：`agent_id`、`tool_name` 只在完整匹配
   `^[a-zA-Z0-9_.-]{1,64}$` 时写入；`agent_id` 不合格写 `null`，`tool_name` 不合格整个字段省略。
   `trace::identifier` 与此等价。
2. **字段白名单（`contracts/trace.schema.json`）**：只允许上表字段，正文/参数/结果/错误文本
   没有承载位置。`trace::append` 只组装契约字段。
3. **错误码白名单（`trace.mjs`）**：`code` 只能是契约枚举里的固定字符串，由映射函数产生，
   从不拼接原始错误文本。
4. **`config.mjs::redact`**：写入前对字符串字段再套一层
   `Bearer\s+\S+ → Bearer [REDACTED]`、`sk-[A-Za-z0-9_-]+ → [REDACTED]`
   （`trace::redact`，Unicode 空白边界与现役 `r5-sealed-api` 的 BEARER 正则同口径）。
   标识符字段本就不会命中，但保留这层防御。

验收里合成密钥同时出现在 prompt 和 `workspace/secret.txt`（被成功读工具读进模型上下文），
断言 `runtime_trace` 全部行、以及 `GET /api/v2/trace` 全部事件里都不出现该串。

## 5. 错误码映射

### 5.1 工具失败（`tool_failed.code`）

宿主工具错误串 → 契约码（`trace::tool_failure_code`）：

| 宿主错误 | code |
|---|---|
| `arguments` | `invalid_tool_arguments` |
| `unknown`（未知副作用） | `unknown_outcome` |
| 其余（`tool_permission`、`path`、`output_limit`、`exec_denied`、`message`…） | `tool_error` |

与 Node `toolFailure(event)` 的三分支一致（Node 的 `invalidArguments` 对应 `arguments`）。

### 5.2 运行失败（`run_failed.code`）

worker 上送的失败码 / 供应商 HTTP 状态 → 契约码（`trace::failure_code`）：

| 来源 | code |
|---|---|
| `malformed_tool_arguments` | `malformed_tool_arguments` |
| `truncated_tool_call` / `output_limit` | `output_limit` |
| `missing_key` | `missing_credential` |
| `turn_limit` | `turn_limit` |
| `context_limit` | `context_limit` |
| `control_stop` | `control_stop` |
| `network_denied` | `network_denied` |
| `tool_error` / `not_found` | `tool_error` |
| `http_401` / `http_5xx`（供应商侧） | `provider_error` |
| 其余未知 | `runtime_error` |

`run_cancelled.code`：`user_cancelled`（显式停止/换档/代次推进）或 `unknown_outcome`
（worker 非成功退出且宿主没有拿到已知失败；派发保持 `needs_check`）。

## 6. 读接口（既有，未改）

`GET /api/v2/trace` 与 `GET /api/v2/conversations/<id>/trace` 由
`r5-sealed-api` 的 `trace` 投影提供，形状：

```json
{"next_cursor": 8, "events": [
  {"seq": 1, "run_id": "…", "step_id": "…", "parent_step_id": null,
   "agent_id": "A", "kind": "run_started", "at": 1796909656807},
  {"seq": 2, "run_id": "…", "step_id": "…", "parent_step_id": "…",
   "agent_id": "A", "kind": "tool_started", "tool_name": "read", "at": 1796909656940},
  {"seq": 5, "run_id": "…", "step_id": "…", "parent_step_id": "…",
   "agent_id": "A", "kind": "tool_failed", "tool_name": "read", "code": "invalid_tool_arguments", "at": …}
]}
```

字段集与 `contracts/trace.schema.json`、前端 `src/interfaces/web/lib/trace-protocol.generated.ts`
一致；前端按 `run_id` 分组、按 `agent_id` 筛选、按 `seq` 排序。

## 7. 与 Node 的已知差异

1. **不做历史回填。** Node `Trace.initialize()` 会把既有 `session:` 记录的事件回填成轨迹行；
   Rust 只写“从本次宿主启动后实际发生的 run”。若库来自 Node（已有 `runtime-trace:version`），
   Rust 直接追加；若是全新库，Rust 建表并写版本标记后从空开始。
2. **`run_failed` 不带 `tool_name`。** worker 只上送错误码，不上送触发错误的工具名；
   Node 在 malformed 工具参数场景可带上 `tool_name`。其余终态字段完全一致。
3. **`run_started` 是独立 autocommit。** 终态行与派发状态变更同事务；工具行在工具执行前后
   各自提交。Node 把它们包在会话写事务里。崩溃窗口内可能出现“有 `run_started`、无终态行”，
   与 Node 的 interrupted 运行表现相同。
4. **非成功退出且无已知失败时**，Rust 写 `run_cancelled(unknown_outcome)` 让前端有收尾；
   Node 在这种场景把会话留在 running/needs_check，轨迹无终态行，直到人工核对。
5. **会话首次运行的 `run_id`**：Rust 以“库里是否已有该 run_id 的轨迹行”判断是否首次；
   Node 以 `session.execution_pid || session.events.length` 判断。两者都保证同会话多次运行
   不会共用 run id。
6. **轨迹初始化时机**：Rust 在宿主启动时建表/写版本；Node 在首次 `prompt` 时初始化。
   因此 Rust 候选在“只读、尚未跑过运行”的库上也能正常返回空轨迹。

## 8. 验收（自足，不拿 Node 当 oracle）

```bash
# 构建（临时 target，跑完清理）
CARGO_TARGET_DIR=$PWD/tmp/trace-target cargo build --offline --locked \
  --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
CARGO_TARGET_DIR=$PWD/tmp/trace-target cargo build --offline --locked \
  --manifest-path src/prototypes/team-runtime-host/Cargo.toml
CARGO_TARGET_DIR=$PWD/tmp/trace-target cargo build --offline --locked \
  --manifest-path src/prototypes/sqlite-manual-dispatch/Cargo.toml

# 单测（含 trace 的映射与脱敏）
CARGO_TARGET_DIR=$PWD/tmp/trace-target cargo test --offline --locked \
  --manifest-path src/prototypes/team-runtime-host/Cargo.toml

# 端到端：隔离宿主 + 回环 HTTPS 假 provider，随机高位端口自起自停
TRACE_TARGET_DIR=$PWD/tmp/trace-target node --test tests/runtime-trace-rust.test.mjs
```

端到端用例覆盖：

- 一轮成功运行：一次成功 `read`、一次参数非法 `read`（`tool_failed invalid_tool_arguments`）、
  一次终态 `stop_working`，`run_finished`；
- 第二轮供应商 401：`run_failed provider_error`；
- 库内行的 kind/字段/seq/因果链/`at` 单调；
- `GET /api/v2/trace` 与库内行逐字段一致，`next_cursor`、分页、字段白名单；
- 合成密钥（prompt 与读入文件）不出现在任何 trace 行/投影里；
- 重开宿主后历史行仍可读、总数不变（不重复写）。
