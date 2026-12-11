# R6 三库写后回退验收

在工程根运行 `node tests/r6-rollback/verify.mjs`。默认适配器离线锁定构建 G52。报告位于输出列出的 `tmp/r6-rollback-*/report.json`，包括逐库历史 SHA-256、消息数、任务数、回执数和派发状态。

正式 Node CLI 创建根库及两条保存会话，并逐库写入基线消息。G52 顺序执行三个带同一请求键、不同正文的 `/new_task` 事务，写入待派发意图。适配器及其工作进程退出后，正式 Node CLI 原址复开各库。测试逐库比较历史、原回执、派发、代次、流和 FTS 条目。Node 同键重放后持久状态不变，续写时原待派发按硬停止语义转为 `discarded`。再次复开后验证旧消息、新任务和两个回执都保留。

G52 要求物理文件名以 `.new-task-fixture.sqlite` 结尾。初始化后为两个保存会话一次性设置相对符号链接，Node 一直使用会话 UUID 对应的入口，G52 使用其解析后的同一物理文件。候选写入后沿用这三份库。

## 候选适配器契约

将 `R6_CANDIDATE_ADAPTER` 设为可信可执行文件的绝对路径。测试启动该进程一次，通过 stdin 发送单份 JSON。

- 顶层提供 `version: 1`、`workspace`、`config`、`rootDatabase` 和 `sessions`。
- 每个会话包含 `id`、`label`、`database`、`realFile`、`request`、`at` 和 `dispatchAgents`。`request` 是正式 `/chat` JSON 请求，`at` 是毫秒时间，`dispatchAgents` 是离线夹具指定的可派发成员。
- 适配器顺序完成三个写入，等待全部工作进程及数据库连接退出，再将单份 JSON `{version: 1, results: [{id, result}]}` 写到 stdout，以状态 `0` 退出。`results` 沿用输入顺序，`result` 为正式 `/new_task` 响应。Node 阶段以同一配置和库路径接管。

这份证据覆盖合成库上的 G52 写入和 Node CLI 回退。在线调度、固定旧版发布包和完整候选包的接管属于完整 R6 验收。
