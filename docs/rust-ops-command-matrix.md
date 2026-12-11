# 运维在线命令矩阵

基线使用 G127 冻结二进制、真实 Node `ConversationApplication` 创建的独立根库和保存库。Node oracle 直接调应用路由，Rust 走实际 HTTP；两者使用同一组公开字段。只使用临时本机回环 HTTPS SSE、合成密钥和显式 `--pi-node`。未运行正式服务或真实供应商，不代表切流批准。

| 公开输入 | Node 已实测 | G127 运维已实测 | 接线边界 |
| --- | --- | --- | --- |
| `/help`、`/list_agent` | 根/保存成功 | 400 `runtime_rejected` | 复用宿主查询事务，使用会话实际队伍键 |
| `/add_agent @C`、`/remove_agent @C` | 根/保存成功 | 同上 | 复用成员/代次事务，从批准配置验证预设 |
| `/new_task`，`run:false`，同键重放、异文冲突 | 成功、成功、400 | 同上，未抵达幂等事务 | 沿用原提交/回执事务，以实际会话队伍键入账 |
| `/satisfy_task`、`/event` (`run:false`) | 根/保存成功 | 同上 | 沿用结项授权及事项事务，同一队伍键 |
| `POST /run` | Node oracle 缺 `agent` 返回 `agent`；保存会话非成员返回 `permission` | 根/保存均 400 `network` | HTTP 只为显式在线运维放行；宿主改用批准配置、物理库作用域及真实队伍键，而非 fixture |

采样调用顺序和可重跑断言：`node tests/r5-ops-command-matrix.mjs HTTP HOST WORKER 59371 baseline`。临时端口必须非 `8765`。Baseline 预期拒绝；传 `candidate` 在统一候选检验：

- 20 个 slash 回执与 Node 一致，包含同键重放、异文冲突。仅对独立时钟字段做归一化，授权有效期仍比较。
- 手动运行在实际回环 HTTP 并行穿透默认/保存库与 Pi；检查缺字段、非成员、同成员 busy、终态及退出后 Node 复开。
- `run:true` 的任务/事项以真实原生工具执行，公开发言绑定相应任务/事项；目标中混入离线成员并不误派，在线请求重放不重复运行。
- `tests/r5-ops-pi-online.mjs` 单独覆盖启动无外发、旧派发不重放、非终结账目拒绝启动。

源码定位：运维闸门在 `src/prototypes/team-runtime-host/src/control.rs` 的操作 allowlist 和 `src/prototypes/r5-sealed-api/src/runtime.rs` 的 `/run` 匹配。原事务模型在 `new_task.rs`、`user_commands.rs`、`member_commands.rs`、`manual_run.rs`；必须绑定 `Host::team()` 和显式运维配置。任务回执复用原事务，保留旧夹具 CLI 的标记限制，运维入口仍检查封存。旧 API、真实供应商和生产切流不在本矩阵内。手动运行的供应商故障响应、角色/权限变更竞态也不是此矩阵的验收结论。
