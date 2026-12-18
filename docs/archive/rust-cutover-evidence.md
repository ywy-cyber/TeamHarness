# 历史：Rust 切流证据索引（2026-12-10）

本索引记录当时的切流条件与证据位置；旧 runbook 的节号用于在 Git 历史追溯，不是现行步骤。当前操作见 [实战验收批次](../acceptance-campaign.md)。**所有演练都在副本或隔离端口上做，正式 8765 与正式库未参与**（唯一例外：只读核对正式库的队列闸门）。

| 门 | 结论 | 证据 |
|---|---|---|
| 回退可用：Rust 写过的库 Node 能原址复开 | 成立 | `tmp/p8-cutover/evidence/rust-write-a.json`、`node-reopen-a/`、`work-a-after-node.json`；`tmp/p8f/evidence/summary.md` |
| 回退前置：非终态派发行为 | 已实测四类 | `tmp/p8f/evidence/dispatch-{g,i,j,k}-*.txt`；runbook §R4.1/R4.2 |
| launcher 认领 / 单实例 / 回退映射 | 成立，且发现硬约束 | `tmp/r6-rehearsal/evidence/`（`06-*`、`13-*`、`15-*`）；runbook §12。**只留旧入口时 launcher 不能认领也不能停 Rust 进程** → 回退期 `entries` 必须同时含新旧两条 |
| 回退门工具：`cutover-audit` 对 Rust 库可用 | 成立（`ready:true`） | 本文件 §附录 A（runbook 内），副本 `tmp/audit-compat/` |
| 影子差异：未登记归零 | 成立（0 条） | `tmp/p8f/evidence/shadow-analysis-f.txt`、`shadow-raw-pi.json`；runbook §10.2 |
| 冻结包：构建 + 校验 + 实跑 | 成立 | `tmp/cutover-package/manifest.json`、`source-inventory.json`；runbook §11 |
| 权限三档（含闸门、可逆、绕行） | 成立 | `tests/p3-permission-tiers.mjs`、`tests/r5-rust-permission.mjs`、`docs/harness-permissions.md` |
| 提示词三层（system/user、每请求重建） | 成立（wire 级） | `tests/p5-session-config.test.mjs`、`tmp/p5/wire-evidence.json`、`docs/session-config-and-prompts.md` |
| 会话 config 与前端入口 | 成立（浏览器） | 59431 真实浏览器验收记录见 `devlog.md`；`docs/session-config-http.md` |
| 运行轨迹写入 | 成立（库 + HTTP + 浏览器） | `tests/runtime-trace-rust.test.mjs`、`tmp/trace-evidence/`、`docs/runtime-trace-in-rust.md` |
| 自我反省 / 提示词版本化 | 成立（真实模型） | `tmp/p7-e2e-evidence/`（SCOPE.md/notes.md v1、审计、版本正文） |
| 全量 Node 基线 | 146/146 | `tmp/accept-TCqz9X`、`tmp/accept-dHr9nQ`、`tmp/accept4.log` |

## 尚未验证（诚实清单）

1. 真实 provider 在**正式端口**上的端到端（切流窗口内才有）。
2. `claimed` 且 PID 存活的**正式**回退链路（只在副本上测过）。
3. 切流包的 release 构建与跨机复跑。
4. 多用户并发、长时间观察期表现 —— **并发缺陷已修 + 复测通过；长时间观察期仍未验证**。2026-12-10 用隔离宿主 + 本地回环 HTTPS 假 provider（零外网）跑 `tests/rust-concurrency-smoke.test.mjs`，库级证据见 `tmp/cc-smoke/evidence/`：
   - **并发语义成立（不再需要测试预切 WAL）**：两会话同时各发一条 chat（每会话 A/B 两 Agent，provider 50ms/300ms 延迟）→ 4 个派发全部 `finished`，峰值 `claimed=4`（会话内 2/2），`dispatch_needs_check=[]`；每会话 2 条 speech、每派发恰好 1 条（无重复回复）、消息不串会话；每会话只由一个宿主 pid 认领且两会话 pid 不共享；S1/S2 收尾约 0.37–0.43s / 1.17–1.20s（50ms 会话先收尾，延迟确实造成交错）。新建会话库实测 `journal_mode=wal`（`db/*.sqlite`、`db-default-journal/*.sqlite` 均为 wal）。
   - **单会话 10 轮**：20 个派发全部 `finished`，20 个 run；`runtime_trace=140` 行（`run_started=20`、`tool_started=50`、`tool_finished=50`、`run_finished=20`），每 run 恰好 1 条开始 + 1 条终态；`ledger_agent_state` 最终 A/B 均 `idle`、`ledger_agent_wait=0`、`session:*` 无 `pendingTools` 残留；每轮 A/B 各 1 条 speech；平均约 0.33s/轮（294–383ms，随机器负载波动）。
   - **stop 打断并发中的会话**：被停会话 2 个旧派发 `discarded`，2 个 run 落 `run_cancelled(user_cancelled)`，0 条 speech；旁观会话 2 个派发仍 `finished`、2 个 run `run_finished`、A/B 各 1 条 speech；stop 回复 `["dispatch:1","dispatch:2"]`（约 0.08–0.10s 返回）。
   - **已修缺陷（两个根因，2026-12-10）**：
     * ① journal_mode 不一致：`src/prototypes/r5-sealed-api/src/create_session.rs` 的 stage 库用 `open_existing` 打开后直接 `BEGIN IMMEDIATE` 建 schema，未设 journal mode，SQLite 默认成 **rollback/delete**；Node `Store` 是 WAL。已修：在 stage 库首次写入前执行 `PRAGMA journal_mode=WAL` 并校验返回 `wal`。**既有 rollback 会话库不迁移**（离线切 mode 需独占锁，风险大于收益；只有新建库是 WAL）。
     * ② 锁被误判成权限：`src/prototypes/team-runtime-host/pi-worker.mjs` 的 `isCurrent()` 用 `catch { return false; }` 把任何读库错误都当“权限已撤销”；`src/prototypes/team-runtime-host/context.mjs` 的只读连接也没有忙等待。已修：Rust 访问层与 Node worker 只读连接统一 `PRAGMA busy_timeout=5000`；`isCurrent()` 改三态（true/false/undefined），忙锁落 `runtime_busy`（暂不可判定），不再落 `tool_permission`；Rust 里 “读库失败即 tool_permission” 的旧分支（`workspace_prompt.rs`、`direct_tools.rs`）改走 `store_failure`/`busy_store_error`，忙锁同样归 `runtime_busy`。
   - **复测结论**：`CC_SMOKE_JOURNAL=default`（不预切 WAL）32/32 断言 PASS，证据 `summary-default-journal.json` 的 `passed:true`、`hostStderr` 无 SQLite 锁错误；默认跑同样 32/32 PASS（`summary.json`）。新增瞬时锁用例：独立连接 `BEGIN IMMEDIATE` 持写锁 1.5s，S6 两个派发仍 `finished`、`run_failed=0`、`system` 错误 0 条、agent_state 收尾 idle，1.78s 内收敛。另加 `tests/rust-sqlite-busy-classification.test.mjs`：rollback 库 600ms 读锁 → `readToolScope()` 等待后返回同一 scope；6s 长锁 → 抛 `runtime_busy`，绝不抛 `tool_permission`（2/2 PASS）。
   - **残余边界**：既有 rollback 库未做迁移，只靠忙等待与归因运行；忙等待上界 5s 仍可能被真实长事务（>5s 持锁）超过；只在本机 127.0.0.1 两个会话、单服务进程内验证；无真实多用户身份/远程并发；观察期是 10 轮短长跑，不是小时/天级浸泡；假 provider 不是真实模型；「同一 Agent 重叠排队（两条 chat 在途）」未纳入本组用例；未覆盖正式端口 8765 与正式库。
   - 证据：`tests/rust-concurrency-smoke.test.mjs`（`CC_SMOKE_JOURNAL` 两种取值都不再预切，均 PASS）、`tests/rust-sqlite-busy-classification.test.mjs`；`tmp/cc-smoke/evidence/summary.json`、`summary.md`、`db/*.sqlite`；`summary-default-journal.json`、`summary-default-journal.md`、`db-default-journal/*.sqlite`。
5. Node 退役后的运维命令归属（`cutover-audit` 目前只在 Node CLI 里）。

## 三条待老板裁定

见 `docs/rust-cutover-rulings.md` §4.3：① 配置 `active` 指向；② 首启建两表签收；③ `agent.mjs` 解冻签收。

## 切流执行（2026-12-11）

**状态：已执行** —— 8765 现由 Rust `serve-operations` 承载（PID 64270），Node 进程已停；双 `entries` 保留用于回退期认领。详表见 `docs/rust-cutover-rulings.md` 第五节，过程记录见 `devlog.md` 2026-12-11 条。

回退包与备份：`tmp/r6-release/backup/`（一致备份）、`tmp/r6-release/projects.json.before`（切前 launcher 配置）、Node 入口仍在 `src/interfaces/cli/main.mjs`（未删）。

## 切流复核（2026-12-15）

**状态：已执行** —— 正式 `http://127.0.0.1:8765/` 当前由 Rust `teamharness-r5-sealed-api serve-operations`（`release` 构建，PID `19664`，detached；2026-12-15 由 debug 切换为 release）承载。启动方式：`node scripts/rust-service.mjs start`（默认 `release`）；PID/日志：`var/run/teamharness-rust.*`；启动参数含 `--enable-full-access`。

切流前检查与数据保护：

- `8765` 无监听，无 Node/Rust 服务进程占用；
- 正式库原始文件备份：`tmp/prod-backup-2026-12-15T05-25-16-561Z/`；更新二进制前再次备份：`tmp/prod-backup-2026-12-15T05-38-52-159Z/`；release 切换前备份：`tmp/prod-backup-2026-12-15T06-41-35-867Z/`；
- 主库 + 7 个已登记会话库逐个 `PRAGMA integrity_check=ok`；
- 逐库 `PRAGMA wal_checkpoint(TRUNCATE)` 均 `busy=0/log=0/checkpointed=0`（原始 4MB WAL 已在备份中保留），随后清理侧文件；`var/data` 无 `-wal/-shm/-journal` 后再启动；
- 备份目录保留作回退依据（位于被 `.gitignore` 覆盖的 `tmp/`）。

启动后验证：

- `GET /`、`/settings/` → 200；
- `GET /api/v2/conversations` → 200（sessions=1、presets=4）；
- `GET /api/v2/harness` → 200（profiles=1、system_source=config）；
- `GET /api/v2/conversations/default/state` → 200（permission=full-access、valid=true、concurrency=3、agents=3）；
- 真实 Chrome 打开 8765 首页与 `/settings/` 均正常渲染（仅只读检查，不在正式库发消息）；
- 临时验收 Chrome、标签与 bridge 已关闭；Rust 正式服务保持运行；
- release 构建：宿主、serving、sqlite-manual-dispatch 三个 crate 以 `--release` 构建；隔离 release 服务实测 state 正常、真实模型回复 `release ok`、context 200、`new_task` 返回 `T-0001`；正式 8765 进程与宿主进程路径均已确认为 `target/release`。

当前剩余（不阻塞已确认范围）：43 个 worker/Pi Node 依赖按兼容边界保留；`tests/` 目录按主人选择保留但已陈旧；Node 运维脚本保留；已启动的 worker 仍使用启动时环境变量；未提交、未推送。
