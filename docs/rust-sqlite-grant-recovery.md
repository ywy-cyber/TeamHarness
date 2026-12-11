# R3：G45 进程崩溃与 Node/Rust 写入回切

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/rust-sqlite-grant-recovery.mjs
```

从工程根运行。需要 macOS、现有 `cc` 和系统 SQLite、支持 `node:sqlite` 的 Node，以及 G45 的离线 Cargo 缓存。不接受数据库路径，不启动服务。真实 Node `Store` / `Ledger` 创建并关闭 WAL 合成种子库；测试仅写 `tmp/` 下的独立副本。运行的是冻结 G45 的同一 Cargo 目标，未修改其源码、SQL 或故障标志。

探针只注入测试子进程。它在真实 `sqlite3_step(COMMIT)` 边界验证事务仍打开且已发生两行变更，按需在调用前或 `SQLITE_DONE` 且恢复自动提交后发出屏障信号并停住。父进程收到指定信号才计入命中，再发 `SIGKILL`、等待退出并确认没有 Rust 成功回执。探针不执行 SQL，不用超时猜崩溃时点。

| 边界 | Node 复开预期 | Node 回切写入 → 无探针 Rust 续写 |
| --- | --- | --- |
| 两行变更后、执行 COMMIT 前 | 授权和计数都保持种子状态 | `G-0002` → `G-0003` |
| COMMIT 已成功、应用回执前 | 授权和计数都已提交 | `G-0003` → `G-0004` |

每次复开检查 `integrity_check`，对照真实 Node `Ledger` 产生的 oracle 快照，包括授权、计数和相邻表；Rust 续写后再由 Node 读取，确保回切期间的新记录被保留。测试输出屏障、编号和 JSON 快照目录。

仅证明这个授权事务在本机 WAL 与两处进程崩溃边界的行为。不覆盖 COMMIT 内部／断电、上层未知回执的幂等重放、其他存储路径或正式切流；未达到完整 R3 退出条件。
