# 历史：R6 切流观察期记录（2026-12-11）

## 结论

**观察期通过。** 88 次采样全部 healthy，无一次失败：单监听、首页 200、`running/queued/needs_check` 始终为 0、三个 Agent 始终 `idle`、5 个会话恒定、服务日志无 `sealed_store` / `sidecar path mismatch` / `operator-approved` / `panic` 类错误。

## 切流事实

| 项 | 值 |
|---|---|
| 切流时间 | 2026-12-11 10:46:00（launcher 启动 Rust） |
| 承载进程 | `teamharness-r5-sealed-api serve-operations`，PID **64270**，全程未变 |
| 端口 | 8765 唯一监听 |
| 切流包 | `tmp/r6-release`（本窗口构建，verify 37/37，profile=debug） |
| 映射 | `entries` 双条（旧 `src/interfaces/cli/main.mjs` + 新 `tmp/r6-release/bin/teamharness-r5-sealed-api`） |
| 备份 | `tmp/r6-release/backup/`（主库 + 4 会话库，一致备份，逐库 integrity ok） |
| 切前配置 | `tmp/r6-release/projects.json.before` |
| 停机审计 | `cutover-audit ready:true`，非终结计数全 0 |

## 观察数据（`tmp/r6-release/observation.ndjson`，每分钟一条）

| 指标 | 值 |
|---|---|
| 采样数 | **88**（10:49:41 → 12:16:52，≈88 分钟） |
| 失败样本 | **0** |
| 首页延迟 | 平均 17.4 ms / p50 16 ms / p95 25 ms / 最大 90 ms |
| 监听 PID 集合 | `{64270}`（单一，无重启） |
| 会话数 | 恒为 5（default + 4 保存会话） |
| 日志错误码计数 | 恒为 0 |
| Agent 状态 | 全程 A/B/C = `idle` |

## 观察期内的功能核验

- 契约：`/api/tasks`、`/api/sessions`、`/api/config`、`/api/ready` → **410 retired**；`/api/v2/state`、`/conversations`、`/trace`、`/audit` → **200**。
- 会话 config：`default` 返回 `source:fallback`、`consistent:true`、`agents:[A,B,C]`，三个 Agent 均未声明 workspace 提示词文件（fallback 语义，符合预期）。
- 权限往返：`workspace-write → read-only → workspace-write` 两次均返回正确档位；`available_modes` 为三档真枚举，`workspace-write`/`full-access` 因 profile 未授写工具而 `available:false`（语义 A 的正确表现）。
- 保存会话：在浏览器切到「验收 · 百智云浏览器」可正常读到历史（`/help` 回显、13:22 的历史消息）；两个保存会话的 Agent 均 `idle`、无 `needs_check`。
- 真实模型：切流后第一轮 chat 由 A/B/C 全部回复，trace 由 6 条增至 28 条；审计为空（本轮未使用写工具）。
- 历史数据：Node 时代写入的 6 条 `runtime_trace` 在 Rust 下可读。

## 未覆盖

- 观察期只有 88 分钟、单机、单用户，不是天级浸泡，也没有多用户并发压测。
- 期间未触发写工具（profile 未授 `write`/`edit`/`exec`），因此审计表在生产上仍为空。
- 未做回退演练（回退能力此前在副本上验过；正式回退须按 runbook R0–R7，且要先清当前代次 `pending`）。
