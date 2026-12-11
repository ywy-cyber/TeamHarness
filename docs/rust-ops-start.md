# Rust 候选本地运维启动

运维入口接收操作员明确批准的绝对规范路径。隔离验收使用 Node 创建的 `backend/data/harness.sqlite` 和 `<ROOT>.conversations/<id>.sqlite`，以及现役配置格式的 `configs/teamharness.example.json`。Web 路径指向 `src/interfaces/web/out`。

```sh
teamharness-r5-sealed-api serve-operations --approve-write-root \
  "$root_db" "$config" "$web_export" "$port" "$host_binary" "$dispatch_binary"
```

入口在 `127.0.0.1` 绑定指定端口。根库及已登记保存库均要求规范路径和单物理库身份。收齐物理库锁并完成检查后才启动宿主。宿主取本地单实例锁后按相同规则复核。`pending`、`claimed`、`needs_check`、未知状态、非静止执行、未完成工具和等待会阻止启动。`finished` 与 `discarded` 历史保留。孤儿或暂存保存库须先由操作员核查。运维启动跳过派发恢复。

`needs_check` 代表已知或未知的未核对副作用。宿主新规则：失败但有宿主可见副作用（audit/版本/消息可查）的派发直接 `finished` 并落 `system` 错误码；只有零副作用失败才留 `needs_check`。切流前如仍有 `needs_check`，先按 `docs/write-tools-and-self-review.md` §9.9 核对：停止写者 → 备份根库与逐会话库 → 只把已证明有副作用且无未知工具的记录改为 `finished` → 重跑 `cutover-audit`。不得为提高启动成功率而批量清成 `finished`。

操作员应先确认旧写者已退出、完成 checkpoint，再执行 `node src/interfaces/cli/main.mjs maintenance cutover-audit --db "$root_db"`。仅在结果为清退时批准根路径。文件锁为候选之间的协作锁，不能约束旧 Node 写者。HTTP 仅面向可信本机，固定 Host 和同源检查不构成用户身份验证；不要反向代理或开放给不可信本机用户。批准目录必须由操作员控制，不允许其他进程替换文件。正式切换由主控办理。

默认仍为离线模式。若操作员明确批准调用配置内的模型，在同一命令末尾加 `--pi-node "$canonical_node"`。启动用 Node 的现行配置校验，active profile 必须可运行；凭据仅由服务端解析。Pi 工作器和手动运行预检取显式 `CONFIG`，不读取夹具模式的 provider 配置环境变量。运行期间由操作员控制配置、数据库及其父目录，不在线替换文件。

此开关接 `POST /api/v2/chat` 和 `POST /api/v2/run`（含默认别名及保存会话）。[离线验证的 slash 合同](rust-ops-command-matrix.md)涵盖帮助、列人、增删成员、结项及任务和事项；可运行成员的新派发进入真实 Pi，不可运行成员不被误派。启动不会自动派发旧工作：非终结账目仍拒绝启动，丢弃和完成记录不重放。保存会话按目录记录、根/子库物理身份及正式 `default` 账本分区读取历史与角色。旧 API 不因此开放，不代表获准切流。需从正式 CLI 访问此候选时，显式选择 [Rust HTTP 模式](rust-cli-cutover.md#显式-rust-http-客户端)，不要用默认 Node 模式打开同库。

```sh
node tests/r5-ops-start.mjs "$http_binary" "$host_binary" "$dispatch_binary" 59186 --browser
node tests/r5-ops-pi-online.mjs "$http_binary" "$host_binary" "$dispatch_binary" 59191
node tests/r5-ops-command-matrix.mjs "$http_binary" "$host_binary" "$dispatch_binary" 59371 candidate
```

验收仅登记临时 `project-launcher` 工作区。完整前端在 Chrome 打开保存会话，刷新恢复历史，默认会话返回独立历史。命令结束后停止隔离实例，再用 Node 复开验证持久数据与物理身份。

Pi 专项用 Node 建两份现役形状的隔离库和受控回环 TLS SSE。先确认拒绝未处理派发及启动零外发，再用默认别名和保存会话分别发送新消息，核对模型、预装历史、公开发言、终态及 Node 原路径复开。
