# G158：旧 HTTP / CLI 只读切流门

继承 [G125 入口盘点](rust-cli-cutover.md)，用冻结 G146 二进制的真实 `serve-operations` 回环端口验证缺口，不把历史探针的离线 Rust `api` 命令当作运行服务。夹具经现役 Node CLI 生成：旧任务、团队交互、旧 Runtime 会话、默认/保存会话各自的 V2 聊天和任务，以及保存会话事项。不开 Pi，不访问正式配置和数据库。

```sh
bin="$PWD/tmp/g146-target/debug"
node tests/r5-legacy-read-contract.mjs "$bin/teamharness-r5-sealed-api" \
  "$bin/teamharness-team-runtime-host" "$bin/teamharness-sqlite-manual-dispatch" baseline
node tests/r5-legacy-read-contract.mjs "$bin/teamharness-r5-sealed-api" \
  "$bin/teamharness-team-runtime-host" "$bin/teamharness-sqlite-manual-dispatch" strict
```

每项比较现役 Node CLI 的退出码和响应、按现役 HTTP 映射的状态、Rust 实际 HTTP 状态和完整正文，并验证显式 Rust HTTP CLI 无回退地忠实呈现候选结果。`baseline` 用于记录差异，`strict` 存在任何差异就拒绝。候选退出后验证两库的 inode 与 SHA-256 不变，WAL 无帧；不要求 SQLite 删除空 WAL 或 SHM。日志不转储正文。

| 入口 | 冻结 G146 结果 / 兼容约束 |
|---|---|
| V2 会话目录和默认/保存元数据 | 3 个正对照完整相等。目录元数据不替代履历。 |
| 旧 `config` / `ready` / `tasks` / `sessions` / `team/:id` | 11 个对照均不等价（含找不到记录时同 `404:not_found` 但消息不同）。CLI 不传 `--path` 默认走 `/api/tasks`，实测同样缺失。 |
| V2 `roster` / `tasks` / `events` / `messages` | 短入口、显式 `default` 和保存会话 28 个对照：22 个差异，6 个 scoped 缺记录错误恰好等价；不能把后者当成已接路由。Node 的短入口缺任务、事项或消息时 HTTP 为 200 空体、CLI 打印 `undefined`；显式会话路径则为 404。现有 Rust HTTP CLI 不解空响应；兼容实现应明确保留策略，不能异动历史契约后将严格门写绿。 |

合计 42 项、33 处不等价。优先维持 `/api/tasks` CLI 默认和 `/api/sessions[/:id]` 旧履历、再接 V2 独立查询；保留已证同会话隔离及错误体。旧写路由和 CLI `agent` 不在本门范围；继续阻断，不给 Node 同库写权。本门也不覆盖模型、权限、文件工具、浏览器或生产切流。
