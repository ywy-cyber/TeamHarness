# Rust 聊天原语解析

Rust 宿主调用 `parse_command` 解析聊天原语。输入与自由文本字段按 UTF-16 码元处理，保留 48 码元截断、尾部提及和 JavaScript 空白行为。

从工程根目录运行：

```sh
cargo test --offline --locked --manifest-path src/prototypes/parse-command/Cargo.toml
```

原生测试覆盖尾部提及顺序、任务标志、缺省 `taskId: null`、Unicode、空白和非法命令。不再需要用旧 Node 解析器作差分基准。
