# 会话聊天入口 admission lane 候选

G54 将 R1 解析器接入后的排序验证延伸到正式 HTTP 请求监听器和会话路由。G35 的生产默认仍为 JS。G39 预留正式 `cli/main.mjs`、`conversations.mjs`、`api.mjs` 和 `team-service.mjs` 接线，依赖仍待处理。G54 的写域限于独立适配器、回归和本说明。

| 入口 | 持久会话和队列键 |
| --- | --- |
| `POST /api/v2/chat` | 根应用的 `default` |
| `POST /api/v2/conversations/default/chat` | 同一根应用和 `default` |
| `POST /api/v2/conversations/<uuid>/chat` | 保存会话 UUID，按现行路由保留大小写及编码校验 |

查询参数不参与键。`%64efault` 沿用当前路由的 404。队列在请求体读完后、`Application.dispatch` 开始解析前同步占位，按进程内的入队顺序执行到应用调用返回。G41 已验证这种顺序与请求头到达顺序不同。每个队列单独限额，失败也会释放。不同保存会话可以提交普通聊天，多个 Rust 命令仍可能竞争同一个解析 worker。

`/add_agent` 与 `/remove_agent` 通过两个聊天别名进入同一队列，真正修改 `Ledger` 成员表。创建保存会话时用另一份库初始化成员。Agent 配置、角色、会话权限、专用 `/stop`、手动 `/run`、后台派发和旧版 Team API 在此候选之外。将来若要扩大排序边界，需要单独确定硬停止、权限操作和断连语义。候选只排序完整的聊天写请求，不合并成员命令内部的数据库事务。

接线点是正式 CLI 创建 `ConversationApplication` 后的一次包装。`serve` 把该包装交给 `server`，`api --method …` 使用同一个包装的 `dispatch`。恢复与等待仍调用原始应用。候选当前镜像已接受的聊天路径形状。正式接线时应从路由解析复用规范会话身份，避免 URL 规则随接口演进而漂移。

```sh
TEAMHARNESS_COMMAND_PARSER=js node tests/rust-session-admission-entry.mjs
"$HOME/.cargo/bin/cargo" build --offline --locked \
  --manifest-path src/prototypes/command-parser-worker/Cargo.toml --target-dir tmp/rust-parse-command-target
TEAMHARNESS_COMMAND_PARSER=rust \
  TEAMHARNESS_COMMAND_PARSER_BIN="$PWD/tmp/rust-parse-command-target/debug/teamharness-command-parser-worker" \
  node tests/rust-session-admission-entry.mjs
```

两种解析器均通过四组。测试直接调用正式 HTTP request listener，经过 body 解析、HTTP 错误映射和实际应用路由。屏障设在默认会话命令执行前，真实 Rust worker 的帧屏障由 G41 覆盖。业务写使用独立合成 SQLite，结束后复开核对。测试没有绑定 socket 或运行模型。
