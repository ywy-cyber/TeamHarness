# R5 Rust 封存库只读接口

G60 的统一 Rust CLI `teamharness-r5-sealed-api api SEAL.r5-sealed GET PATH` 直接读取 SQLite。首批接口包括会话目录、默认与保存会话元数据、会话不存在错误，以及默认与保存会话的公开轨迹。CLI 使用退出码和标准输出或标准错误返回与 Node 对应的 JSON。轨迹从实际行读取，支持前向游标、最近页、原有查询验证和空页游标。

候选复用 G43 的 `mode=ro&immutable=1` 读取器。测试以 G56 的配置和请求在隔离目录运行正式 Node CLI，关闭各源库后复制到封存目录。`catalog.sqlite` 是根库，`<uuid>.sqlite` 是保存会话库。每个副本带 `fixture:r5-sealed` 标记并设为只读，SQLite 侧文件会导致拒绝打开。候选从 `fixture-config.json` 生成离线配置下的预设摘要。轨迹要求 Node 在封存前初始化，包含需要迁移的历史轨迹时也由 Node 在封存前完成初始化。

```sh
node tests/r5-contract/replay.mjs
CARGO="$HOME/.cargo/bin/cargo" node tests/r5-rust-sealed-api.mjs
```

Rust CLI 差分覆盖 G56 首批六个 GET 响应，以及八个轨迹用例和两个封存防护用例。

G66 在同一个二进制增加 `serve SEAL.r5-sealed`。服务绑定 `127.0.0.1:0`，通过 stdout JSON 的 `address` 公布系统分配的端口。HTTP 和 CLI 共用 GET 路由、JSON 响应和应用错误类型。静态首页取自封存目录的 `web/out/index.html`。回环服务采用单连接处理和 `Content-Length` 请求体，G56 的畸形对象错误文案可直接对照，其余畸形 JSON 文案来自 Rust 解析器。

会话 `state` 从现有账本、成员、等待和派发表读取。默认别名使用同一根库，保存会话使用各自副本。封存服务的 `running` 为空，因为此进程没有执行器。过期等待在返回中按读取时刻投影。空工具的离线预设是 state 的配置前提。

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/r5-rust-sealed-http.mjs
```

回归经真实回环连接核对 G56 状态、JSON 错误和静态响应头，同时比对完整会话 state 的 Node CLI 输出。额外合成用例从真实 Node 任务和待派发记录验证非空 state。

## 单写者宿主组合（G69）

`teamharness-r5-sealed-api serve-runtime FIXTURE HOST G49_WORKER` 复用同一回环 HTTP handler。仅允许专用 `.r5-runtime` 目录下的现有合成写库：要求写能力标记、拒绝封存标记和封存目录、非普通文件、硬链接、只读文件以及启动前存在 SQLite 侧文件的库。校验通过才启动 R4 宿主。测试目录和工件由调用方独占，不允许并发替换路径。原 `serve` 保持封存只读，不能获得写能力。

公共 `GET /api/v2/state`、`GET /api/v2/trace` 及其显式 `default` 别名共用 SQL 投影。运行模式用普通 SQLite 只读连接读取当前 WAL，state 的多条查询在一个读事务中完成。`running` 反映当前代次、由活宿主 PID 持有的派发。`POST /api/v2/runtime/stop` 返回宿主的 `stopped` 帧。

G71 在 `serve-runtime` 参数末尾加 `--pi-node /absolute/path/to/node`，启用注入传输的 Pi 夹具。`POST /api/v2/chat` 和 `POST /api/v2/conversations/default/chat` 共享 G68 宿主的写事务。HTTP 脱敏后经 G70 私有控制帧发送普通聊天，用关联 ID 读取已提交回执。丢失宿主响应时禁用后续写请求，保留 SQLite 上的状态查询。

普通聊天支持 `run` 省略或为 `true`，点名通过正文 `@`。G68 直接持有派发，普通聊天回执的 `stopped` 目前没有 Node 会话 ID。候选支持 `/new_task` 和 `/stop`，其余斜杠原语返回 `command` 边界错误。

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/r5-rust-runtime-composition.mjs
```

## 保存会话写路由（G74）

`serve-runtime` 在启动时从根库的 `conversation:` 记录读取保存会话，从 Node 的 `<根库路径>.conversations/<uuid>.sqlite` 原路径加载各库。保存库必须携带 `fixture:r5-runtime-writer=true` 及与目录记录一致的 `fixture:r5-runtime-conversation`。目录和文件都必须解析到预期路径。候选在启动宿主前取得夹具工作目录内按设备号和 inode 命名的独立文件锁，宿主退出后释放。路径、文件身份和文件写权限在请求前重新核对。夹具目录由测试独占。

真实 `POST /api/v2/conversations/<uuid>/chat` 和同会话 `GET state` 使用该会话的宿主。默认会话的两个别名仍共用根库。各宿主可同时保持 Pi 在运行，HTTP 请求接纳保持顺序处理。保存会话目录在启动时固定。测试启用 `TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF=1`，在 EOF 后停止所有宿主并等待它们退出，再由 Node 从原路径复开。

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/r5-rust-saved-writers.mjs
```

## 建任务与停止（G79）

默认和保存会话沿用同一 `/chat` 写路由。请求字段为 `text`、`run` 和可选 `request_id`。`/new_task` 将业务请求键送入 G73 同库事务，宿主控制帧使用独立关联 ID。相同会话和请求键重放原回执，回执标记 `replayed: true`。同一键用于不同正文或不同 `run` 返回 `400 idempotency_conflict`。

`POST /api/v2/stop`、`POST /api/v2/conversations/<id>/stop` 以及 `/chat` 中的 `/stop` 都调用所选宿主的停止操作。公开 stop 返回 `{stopped: string[]}`，候选使用 `dispatch:<id>` 标识被停止的派发。原 `/runtime/stop` 继续提供代次和 Pi 取消确认，适合隔离验收。上述保存会话回归同时覆盖 UI 字段、重试、任务运行状态和关闭后 Node 原路径复开。

## 会话权限（G93/G100）

`PATCH /api/v2/conversations/<id>/permission` 仅接受 `{"mode":"read-only"}`，`workspace` 和 `full-access` 返回 `400 permission`。同一会话宿主在一个 SQLite 事务内改变档位、推进代次、废止旧派发并清除活跃成员的等待。提交后复用宿主刷新取消旧 Pi 执行。重复设置只读返回当前档位，代次维持原值。

`node tests/r5-rust-permission.mjs` 对比真实 Node 应用并注入两类回滚故障。传入 G75 的三个 Rust 二进制绝对路径可同时验证回环 HTTP、活动 Pi 取消、默认会话隔离以及 Node 复开。
