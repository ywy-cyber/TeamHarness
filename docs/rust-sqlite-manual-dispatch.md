# R3：手动派发的代次门与原子认领

本切片移植 `src/application/team-service.mjs:495` 中手动 `run` 的 `RunGeneration.commit` 持久边界。`/new_task` 的真实外层事务还包含硬停止、广播、授权发放和消费、任务及搜索索引、可选派发和回执；本切片没有从中拆出一个伪造的授权＋回执事务。

Rust 在单个 `BEGIN IMMEDIATE` 中读取 `records` 的 `control:run-generation`，拒绝过时代次；然后按 `Ledger.expireWaits` 转换当前队伍已到期、旧类型及孤儿等待状态，再根据有效核查等待与同代次未完成派发决定是否入队。忙时保留等待清理，但不写派发。成功时插入 `pending` 并以现有队列条件认领为 `claimed`，记录本进程 PID；认领失败回滚两种写入及等待清理。`team_dispatch` 的作用域沿用会话副本，不自行添加队伍键。重复请求不是幂等回执：只在同代次同 Agent 仍有未完成派发时返回 busy。

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/rust-sqlite-manual-dispatch.mjs
```

只操作真实 Node `Store` / `Ledger` / `SqliteDispatch` 建库并关闭后的合成副本。Oracle 用现行 JS 原语按正式手动分支顺序执行，比较 Node 复开快照及 `integrity_check`；新认领 PID 单独校验后才归一化。覆盖正常认领、重复与不同负载、有效核查等待、已有 pending/needs_check、过时代次、认领 SQL 异常和认领零行两类回滚。

原型只接受已存在且带标记的专用合成副本，输入为调用方已验的成员、代次、时钟与序列化上下文。复用冻结 G45 的 SQLite 包装，不改 G45/G47，不增加 Cargo 依赖。它不做成员鉴权、凭据检查、运行绑定、认领后调度或崩溃恢复。退出子进程的认领仅用于快照对照，不给正式调度器消费。系统 SQLite 锁忙直接报错，不声称复刻 Node 的 busy timeout 或完成 R3 切流条件。
