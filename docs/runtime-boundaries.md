# 运行时边界

- **Rust**：`r5-sealed-api` 提供 HTTP，`team-runtime-host` 负责成员、派发、工具授权和恢复。部分共享模块由 Rust 入口通过 `#[path]` 或 `include!` 编入；判断是否可删除不能只看 Cargo 依赖。
- **Node/Pi**：保留模型请求、Pi 执行、上下文预览和压缩，以及工作器所需的配置、权限投影和只读台账。`scripts/cutover-runtime.mjs` 冻结 Node 运行时及锁定依赖，校验工作器入口和文件摘要。旧 Node HTTP、本地 `api`、`serve`、`agent` 和 `accept --stage` 不再存在。
- **工作台**：Next.js 静态导出到 `src/interfaces/web/out/`，由 Rust 提供页面和 API。权限页使用现行对象数组契约，Agent 库读取规范投影；旧库记录由 Rust 兼容，不再由前端重试旧接口。目录浏览和命令执行均走 `bash`；`exec` 和 `list_directory` 已退役。
- **回归**：工具台账按权限策略校验工具名和必需标记，不维护固定数量。保留现役行为的隔离夹具、Rust/Pi 回归和离线发布校验；已退役的 Node 差分入口不再运行。以 [README 的验收命令](../README.md#验收)为准。

启动、监控和重启见[实战验收批次](acceptance-campaign.md)。现有会话数据库、测试快照和运维证据不属于源码清理范围。
