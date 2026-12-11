# R3：Store / Trace 只读合成副本兼容

这是 R3 的第一条只读证据，不是 R3 退出验收。Rust 原型没有接进 TeamHarness；不允许对正式库、热库或未经封存的 WAL 文件运行。

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/rust-sqlite-store.mjs
```

测试在 `tmp/` 中用真实 `Store` 写两种合成源库：只有 Store，以及 Store 加真实 `Trace` 建表和写入。仅 fixture 生成阶段可写数据库；源库从 WAL 转为 DELETE journal 并关闭后才复制，副本设为只读。Node oracle 以 `node:sqlite` 的 `readOnly` 打开同一批副本，Rust 以系统 `libsqlite3` 的 `SQLITE_OPEN_READONLY`、`mode=ro&immutable=1` 打开并检查连接和语句为只读；发现 `-wal`、`-shm` 或 `-journal` 先拒绝。这不是热快照或防并发修改机制，调用方必须先提供真正封存的副本。

逐项比较 `sqlite_schema`（含 SQL 与自动索引）、`records` 列元数据、有序键与原始 JSON 文本、可选 Trace 的序号和原始事件 JSON。覆盖覆盖写的最终值、缺项与显式 `null`、空值、Unicode 规范化差异、嵌套 JSON 和 SQLite URI 特殊字符。负例覆盖缺文件和 WAL 伴随文件；验收还比较副本目录项、SHA-256、文件模式及 inode，确认读取没有创建或改写副本和 sidecar。Node oracle 的 JSON 和输入副本保存在该次输出目录。

当前开发机没有缓存 `rusqlite`，原型直接链接 macOS SDK 提供的 `libsqlite3`；JSON 序列化使用已缓存且锁定的 `serde_json`。构建走 `cargo build --offline --locked`。本轮实测 Node SQLite 3.50.4 与系统 SQLite 3.43.2；不外推其他平台、历史真实库、热 WAL、会话目录恢复、FTS、写入事务、竞争或跨版本回退。
