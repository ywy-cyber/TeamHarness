# R3：`/new_task` 幂等提交

以 `src/application/new-task-command.mjs:21` 与 `src/application/team-service.mjs:194` 为边界，不把 G49 的 busy 当作回执。独立 Rust 工件在会话数据库的同一个 `BEGIN IMMEDIATE` 内查摘要键与允许读取的旧键。同键同指纹从已存回执返回，不推进代次也不补派发；同键不同指纹报 `idempotency_conflict`，不写数据库。新请求才写代次、打断旧会话、淘汰旧派发和清等待，然后写用户广播、发放及消费授权、创建任务、维护 stream/FTS、按就绪状态写待派发，最后写回执。一并提交或一并回滚。

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/rust-sqlite-new-task.mjs
node src/interfaces/cli/main.mjs accept --stage command-idempotency
```

差分 oracle 走真实 Node 会话 API，只替换提交后的调度调用，防止运行模型。测试在真实 Node 建库并关闭后复制，仅写 `tmp/` 下带标记的合成副本。Node 复开比较业务表、解析后的 JSON、FTS 索引、派发和完整性；覆盖 ready、deferred、双向回执重放、文本和 `run` 冲突、旧回执及真实回执写入故障后的全量回滚和可重试。授权表记录已消费；回执保留消费前授权快照，和 Node 一致。

这是带请求键的存储切片，不是 HTTP、解析或调度替代。调用方提供已经按 Node 契约解析、脱敏、验证并计算的字段、摘要键、可读取的旧键、运行状态和派发资格；就绪资格的计算不在 Rust 中，混合预设未做端到端差分。工件当前只支持无需截断的任务标题及正常 Node schema 数据，不承诺损坏数据、任意旧版本、生产锁等待、崩溃恢复或无键提交。返回的 `dispatched` 仅表示提交了派发意图；不 abort 进程或启动执行器。G45/G47/G49 和组合候选不改，不接正式库、不切流。
