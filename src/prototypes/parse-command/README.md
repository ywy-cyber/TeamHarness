# Rust 聊天原语解析

`parse_command` 处理 `/help`、`/stop`、`/list_agent`、`/add_agent` 和 `/remove_agent`。输入按 UTF-16 码元处理。帮助文本由 `src/help.txt` 编入。目标和问题命令由宿主的 `goals.rs` 与 `questions.rs` 处理。

从工程根目录运行：

```sh
cargo test --offline --locked --manifest-path src/prototypes/parse-command/Cargo.toml
```

用户示例见[工作流](../../../docs/workflow.md)。
