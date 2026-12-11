# R3：Rust 写入 `new_task` 授权的跨表事务

G45 实现 `src/infrastructure/ledger.mjs:140` 的 `Ledger.issueGrant` 下层存储切片。范围仅为 `kind=new_task`、`created_by=user`，输入是调用方已经按现行 Node 规则脱敏并去除首尾空白的证据，以及会话 ID、时钟和 TTL。它不是授权入口，不替代用户鉴权、`satisfy_task` 校验或授权消费，也不接进 Node、launcher 或正式数据库。

Rust 链接系统 `libsqlite3`，只以 `READWRITE` 打开已存在的 `.grant-fixture.sqlite` 文件，要求有 Node 测试专用标记。单个 `BEGIN IMMEDIATE` 内重检标记，读取并递增 `ledger_counter.G`，按现有 ID 规则在 `ledger_grant` 插入完整行，再提交；SQL 使用绑定参数。任何一步失败都回滚。原型遇到写锁时明确返回 `SQLITE_BUSY`，不自动重放；这不是对 Node 生产 `busy_timeout` 策略的迁移。

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/rust-sqlite-grant.mjs
```

验收只从真实 Node `Store` / `Ledger` 建成、关闭的合成源库复制。分别对两个副本用现行 Node `issueGrant` 与 Rust 事务，Node 复开 Rust 副本，比较对象及原始表。另测 SQL 触发器拒绝插入、两表写入后提交前故障、Node 明确持有写锁时 Rust 返回忙且无残留、锁释放后分配下一个唯一 ID，以及缺少 fixture 标记拒绝。此切片不证明正式授权语义、跨平台 SQLite、崩溃恢复或完整 R3 退出。
