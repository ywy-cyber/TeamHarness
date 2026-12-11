# Rust `parseCommand`（G30 R1）

纯解析原型；不接 CLI、HTTP、Web、SQLite、Pi 或正式流量。入口 `parse_command` 接收 JavaScript 字符串对应的 UTF-16 码元；不移植 `String(input ?? '')` 的任意 JS 值强制转换，因为正式命令路由只传字符串。自由文本字段保留码元，不能用有损 UTF-8 转换替代：48 码元截断允许留下半个代理对。正则内部把代理码元各自映射到保留标量，匹配后恢复；提及和任务 ID 字符范围不含这些码元。错误消息（含未知命令附带的帮助正文）与 Node 一起差分；Node 文案变化会暴露差异。

从工程根目录运行（只用缓存依赖，Cargo 未在 `PATH` 时指定 `CARGO`）：

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/rust-parse-command.mjs
```

测试直接调用 `src/application/commands.mjs` 的 `parseCommand`，逐例比较完整成功对象或错误码和消息；`event.taskId: null` 与字段缺失不可互换。覆盖 V9 的解析案例、大小写、历史/候选别名拼法的当前拒绝行为、UI/工具别名不被误当聊天命令、尾提及去重和边界、任务标志、Unicode、JS 空白集合及固定种子组合。本入口仅供离线差分，不改变正式 `accept` 或命令语义。
