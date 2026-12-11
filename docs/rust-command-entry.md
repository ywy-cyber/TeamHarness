# Rust 命令解析：显式离线接线

本接线不是 G30 的 R2 退出：R2 仍须在同一领域事件序列上比较允许/拒绝、状态、后继，以及未授权时无写意图。本轮只有聊天原语解析替换槽；Node 仍是授权、业务规则、事务、代次与派发的唯一所有者。

`POST /api/v2[/conversations/:id]/chat` 的斜杠分支和 `TeamService.chat` 内部入口都汇于 `TeamService.command`。正式 `api`、HTTP handler 由此共享选择；其他路由无需解析器。`TEAMHARNESS_COMMAND_PARSER` 缺省或为 `js` 时同步调用原实现，不启动子进程。验收进程显式设置 `rust` 和 `TEAMHARNESS_COMMAND_PARSER_BIN`（可信操作员固定的绝对可执行文件，不接受请求指定），在第一次命令时启动一个无 shell、空环境的持久异步 worker。一次请求只选一个解析器，Node 只执行一次；此处不做影子执行，也不写第二份状态。

从工程根目录验证（示例配置关闭网络，不开监听，不接正式库）：

```sh
export PATH="$HOME/.cargo/bin:$PATH"
node tests/rust-command-entry.mjs
TEAMHARNESS_COMMAND_PARSER=rust \
TEAMHARNESS_COMMAND_PARSER_BIN="$PWD/tmp/rust-parse-command-target/debug/teamharness-command-parser-worker" \
node src/interfaces/cli/main.mjs api --db "$(mktemp -d "$PWD/tmp/rust-command-manual-XXXXXX")/harness.sqlite" \
  --method POST --path /api/v2/chat --body '{"text":"/list_agent","run":false}'
```

测试预先用 `cargo build --offline --locked` 构建工件。正式请求只运行绝对路径的现成工件，不调用 Cargo。协议为私有标准输入/输出 FIFO JSONL；输入和自由文本按 UTF-16 码元传递，worker 逐帧刷新。进程内最多 32 个未完成解析，单输入最多 1 Mi UTF-16 码元，单响应至多 16 Mi 字符，解析等待上限 5 秒。命令语义错误仍是 `command`；配置、启动、退出、超时和协议故障为 `command_parser`。worker 故障使本进程的 Rust 解析槽保持失效，既不自动重启也不回退、重放或执行业务；其他路由仍可用。回退需由操作员在后续实例显式选 `js`，本轮未切换任何实例。

Rust 路径在业务执行前多一个异步等待；普通聊天不排在解析队列，可能先于已进入解析的命令到达业务层。此处不声称跨请求顺序等价，也不授权用于生产。离线 HTTP 验收直接调用实际 handler，不绑定端口。
