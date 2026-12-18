# 运行时边界

- **Rust**：`r5-sealed-api` 提供 HTTP，`team-runtime-host` 负责成员、派发、工具授权和恢复。部分共享模块由 Rust 入口通过 `#[path]` 或 `include!` 编入；判断是否可删除不能只看 Cargo 依赖。
- **Node/Pi**：保留模型请求、Pi 执行、上下文预览和压缩，以及工作器所需的配置、权限投影和只读台账。`scripts/cutover-runtime.mjs` 冻结 Node 运行时及锁定依赖，校验工作器入口和文件摘要。旧 Node HTTP、本地 `api`、`serve`、`agent` 和 `accept --stage` 不再存在。
- **工作台**：Next.js 静态导出到 `src/interfaces/web/out/`，由 Rust 提供页面和 API。权限页使用现行对象数组契约，Agent 库读取规范投影；旧库记录由 Rust 兼容，不再由前端重试旧接口。目录浏览和命令执行均走 `bash`；`exec` 和 `list_directory` 已退役。
- **回归**：工具台账按权限策略校验工具名和必需标记，不维护固定数量。保留现役行为的隔离夹具、Rust/Pi 回归和离线发布校验；已退役的 Node 差分入口不再运行。以 [README 的验收命令](../README.md#验收)为准。

## 状态与排障

主库 `var/data/harness.sqlite` 保存默认会话及会话目录，保存会话使用 `harness.sqlite.conversations/<UUID>.sqlite`。不要把一个会话的编号、游标或目标状态用于另一分库。

| 需要核对的事实 | 位置 |
|---|---|
| 谁在场、是否空闲 | `ledger_roster`、`ledger_agent_state` |
| 发出的消息、时间线、检索 | `ledger_message`、`stream`、`ledger_search` |
| 目标、问题、配置 | `records` 中的 `goal:`、`question:`、`conversation-config:` 等键 |
| 派发与工具运行 | `team_dispatch`、`runtime_trace`、`audit_event` |
| 单个成员的连续上下文 | `context_log_entry`、`context_log_meta`；网页通过 transcript 查阅执行记录 |

排障先查 `state` 的 `running`、`queued`、`dispatch_needs_check`、`pending_async_tools` 和 `goals`，再按成员、派发和调用编号读 transcript 与 trace。不要把工具接单、空闲或成员的完成声明当作产物验收。连接失败检查供应商协议、凭据引用、预算和错误原文；权限拒绝核对成员选择、会话档位及工作区。

结果不确定时先查副作用，不直接重放命令。维护前停服并一致备份主库及相关分库，不能只复制正在写入的 SQLite 主文件。`node src/interfaces/cli/main.mjs maintenance discard-dispatch --db SESSION_DB --id ID` 默认仅预览，确认对应派发可以丢弃后才考虑应用预览令牌。

正式启动见[项目入口](../README.md)，独立监控见[实战验收批次](acceptance-campaign.md)。
