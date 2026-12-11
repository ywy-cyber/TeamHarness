# R6 切流 Runbook（Node → Rust）

> 状态：**准备稿，未执行切流**。本文只把切流所需的检查、命令、失败即停条件、回退与观察期写死；**不表示 R6 已通过，也不构成切流授权**。切流须老板签业务门，技术门须独立复核人 + 数据与运维负责人签收（`docs/rust-cutover-gates.md` §3 R6、§4 切流门）。
>
> **本次演练是在副本上做的，正式库未参与。** 唯一副本根目录：`tmp/p8-cutover/`；证据索引：`tmp/p8-cutover/evidence/p8-evidence.md`。正式 `8765` 未起停，`59431` 未触碰，`doc_project_startup/projects.json` 未修改，`backend/data/**` 未写入。
>
> 依据：`docs/rust-cutover-gates.md`、`docs/rust-ops-start.md`、`docs/rust-candidate-launcher.md`、`docs/rust-legacy-retirement.md`、`docs/rust-legacy-read-contract.md`、`docs/harness-permissions.md`、`tests/r6-rollback/`、本次副本演练证据。

## 0. 结论先行

1. **可以回退**：Rust 写过的副本可由 Node 在同一路径原址复开，历史、回执、代次、任务/事项、队列空态都可读，Node 可继续写入且不重放（证据见 `tmp/p8-cutover/evidence/p8-evidence.md` §2.1）。
2. **现在还不能切**，还有 1 个未过门项：
   - **生产配置起不了 Rust（阻断）**：`configs/teamharness.json` 的 `active` 是 `proposed`（`network:false`）；`serve-operations --pi-node` 要求 active profile `ready`，实测直接拒绝启动。切流前须老板在「改 active / 另给 approved 配置」之间选一条并签收。
3. **影子读差异已收敛（P10 由阻断转为可过）**：Rust `/api/v2/state` 曾用 `kind NOT IN ('direct','reply')` 过滤点对点消息（同一副本 33 vs Node 50），前端 `work-trace.tsx` 的「点对点」面板正是从 `state.messages` 筛 `direct/reply/handoff`，切流后历史会消失。已在 `src/prototypes/r5-sealed-api/src/state.rs` 去掉 kind 过滤，与 Node `ledger.listMessages({limit:200})` 同口径（13 个字段、`targets`/`points` 仍解析为数组）。2026-12-10 重跑影子：两个 `/state` 路由两侧均 50 条、类型集合与逐字段完全一致；pi 轮 33 条路由 0 未登记语义差异（23 条既有登记/非语义 + 5 条本次新增登记，逐条见 §10）。回归：`tests/r5-state-message-visibility.test.mjs`（断言 direct/reply 不丢、私信正文不进共享检索、收件人边界不变）。
4. **切流构建必须重做**：本次演练期间源码被并发修改，20:01 曾编译失败（`permission.rs` E0618），20:09 起才可编译。演练用的是 `tmp/p8-cutover/build-final/`（SHA-256 已记录），**不能**当切流包。

## 1. 前置检查表（P0–P10，全部通过才允许进入第 2 节）

约定：
- 工程根 `ROOT=/Users/ychyang/Documents/TeamHarness`。
- 正式主库 `DB=$ROOT/backend/data/harness.sqlite`，逐会话目录 `DB.conversations/`。
- launcher 前缀（下称 `LAUNCHER`）：
  ```sh
  python3 ~/Documents/skills/skills/project-launcher/launcher.py --workspace ~/Documents/TeamHarness
  ```
- 切流发布目录（建议）：`$ROOT/tmp/r6-release/`；二进制放在 `tmp/r6-release/bin/`。目录在工程根内，launcher 才能按 `entries` 认领。

| 门 | 检查 | 命令 | 期望 / 失败即停 |
|---|---|---|---|
| P0 构建冻结 | 从**同一份源码**构建三件套并记 SHA | `mkdir -p tmp/r6-release/bin`；`for c in r5-sealed-api team-runtime-host sqlite-manual-dispatch; do ~/.cargo/bin/cargo build --offline --locked --manifest-path "src/prototypes/$c/Cargo.toml" --target-dir "$PWD/tmp/r6-release/build"; done`；`cp tmp/r6-release/build/debug/teamharness-{r5-sealed-api,team-runtime-host,sqlite-manual-dispatch} tmp/r6-release/bin/`；`shasum -a 256 tmp/r6-release/bin/* src/infrastructure/config.mjs src/prototypes/team-runtime-host/*.mjs src/interfaces/web/out/index.html > tmp/r6-release/SHA256SUMS` | 任一编译失败、SHA 文件缺失、源码在构建后又变（比对 mtime/SHA）→ **停**。注意 Rust 二进制运行时会加载源码树 JS，只冻结二进制不够 |
| P1 单实例与归属 | 同一时刻只有一个服务实例 | `LAUNCHER status TeamHarness` | `ready:true` 且 `pids` 恰 1 个；多于 1 个 → 停 |
| P2 端口独占 | 8765 只被本工程进程监听 | `/usr/sbin/lsof -nP -iTCP:8765 -sTCP:LISTEN` | 恰 1 行；无监听 / 多监听 → 停 |
| P3 PID 归属 | 监听者就是 launcher 记录的那个进程 | `ps -o pid,ppid,pgid,lstart,command -p <PID>`；`lsof -a -p <PID> -d cwd` | command 与 `doc_project_startup/projects.json` 的 `command` 一致、cwd 为工程根；不一致 → 停，**不得按端口 kill** |
| P4 主库路径 | 主库与逐会话目录唯一、规范 | `realpath backend/data/harness.sqlite backend/data/harness.sqlite.conversations configs/teamharness.json src/interfaces/web/out`；`stat -f '%d:%i nlink=%l %Sp' backend/data/harness.sqlite` | 全部为绝对规范路径；主库 `nlink=1` 且属主可写；`DB.conversations/` 下只有主库 catalog 里登记的 `*.sqlite`（无 orphan、无 `.building`）→ 否则停 |
| P5 会话空闲 | 所有会话无活运行、无待派发/已认领 | `for id in default $(sqlite3 "file:$DB?mode=ro" "SELECT value FROM records WHERE key LIKE 'conversation:%'" \| jq -r .id); do curl --noproxy '*' -fsS "http://127.0.0.1:8765/api/v2/conversations/$id/state"; done` | 每个响应 `running:[]`、`queued:[]`、`dispatch_needs_check:[]`；任一非空 → 停（先处理） |
| P6 空队列（停机后硬门） | 主库与 4 个会话库逐库核对 | 停服并 checkpoint（见 S3）后：`node src/interfaces/cli/main.mjs maintenance cutover-audit --db "$DB"` | `ready:true`；每库 `dispatch.pending=0, claimed=0, needs_check=0, unrecognized=0`；`runs.running=0, pause_requested=0, cancel_requested=0`；`pendingTools=0`；`wait.total=0`。任一不为零 → **停**，不得靠启动探测队列 |
| P7 WAL/SHM 清理 | `serve-operations` 启动前拒绝库旁 `-wal`/`-shm`/`-journal` | `for db in "$DB" "$DB".conversations/*.sqlite; do sqlite3 "$db" 'PRAGMA wal_checkpoint(TRUNCATE);'; done` 输出应为 `0\|0\|0`；再 `find backend/data -name '*-wal' -o -name '*-shm' -o -name '*-journal'` | checkpoint 出现 busy 非 0 或仍残留侧文件 → **停**；确认无写者后才可 `rm -f "$db-wal" "$db-shm" "$db-journal"`。实测残留时报 `sealed_store: snapshot has SQLite sidecar; refusing immutable open`。**本门只针对停机后切流前的旧库**；Rust 运行期新建会话库是 WAL，带 `-wal/-shm` 属正常，不得按 P7 删除 |
| P8 配置可启动 | active profile 必须 `ready`、所有 profile 同一 workspace 根 | 用**待切配置**跑一次 dry-start（副本上），或 `node src/interfaces/cli/main.mjs config --file <待切配置> --profile <active>` | 当前正式配置 `active=proposed`（network:false）会报 `operator-approved Pi config must be valid and its active profile ready` → **当前即阻断**。须老板先裁定：改 `active` 为可运行 profile，或另给一份等价 approved 配置（profiles/presets 名称须与正式一致，供保存会话解析） |
| P9 回退映射 | launcher 能识别新进程，也能识别旧进程 | `doc_project_startup/projects.json` 的 `entries` 暂留两条：`["src/interfaces/cli/main.mjs", "tmp/r6-release/bin/teamharness-r5-sealed-api"]` | 缺任一条 → 停（回退时无法用映射停机，只能按端口猜杀，禁止） |
| P10 影子差异 | 未登记差异清零 | `node tmp/p8-cutover/shadow-compare.mjs <rustPort> <nodePort> pi <新副本目录> tmp/p8s-target/debug`；`node tmp/p8-cutover/analyze-shadow.mjs pi`（重跑命令与副本准备见 §6） | **当前状态：已收敛**，2026-12-10 重跑 pi 轮 33 条路由：0 未登记（23 条既有登记/非语义 + 5 条本次新增登记，逐条见 §10）；`/state` 两侧 default 11/11、saved 50/50 且逐字段一致。再出现任何未登记语义差异 → **停**；不得把差异改测试/改契约抹平 |

P8 方案 B（不动正式配置）的可执行生成方式（改完必须 dry-start 并签收）：

```sh
cp configs/teamharness.json tmp/r6-release/teamharness.r6.json
# 只改 active 为老板批准的 ready profile，profiles/presets 名称保持不变（保存会话按名称解析）
jq '.active = "baizhi-deepseek-flash"' tmp/r6-release/teamharness.r6.json > tmp/r6-release/config.tmp   && mv tmp/r6-release/config.tmp tmp/r6-release/teamharness.r6.json
python3 -m json.tool tmp/r6-release/teamharness.r6.json > /dev/null
# dry-start（副本库上）验证 P8：启动成功即立即停，不接流量
```

**现在（准备时）P8 不过；P10 的影子读差异已收敛（2026-12-10 修复 `/state` 的 `direct/reply` 后重跑，见 §6、§7）**；P0 需在切流时重做。其余 P1–P7、P9 在 2026-12-10 的副本演练中已实测可用（证据见 §6）。

### 1.1 journal 策略与忙锁参数（2026-12-10 已修 + 复测通过）

> 对应缺陷：`docs/rust-cutover-evidence.md` 第 4 条（并发冒烟实测）。修复前 Rust 新建会话库是 rollback/delete，Node `Store` 是 WAL；并发下宿主报 `SQLite status 5: database is locked`，worker 的 `isCurrent()` 还把瞬时锁误判成 `tool_permission`。

**journal 策略**

- **新建会话库：WAL。** `src/prototypes/r5-sealed-api/src/create_session.rs` 在 stage 库（`.<id>.building`）首次写入前执行 `PRAGMA journal_mode=WAL`，并校验返回值必须是 `wal`；随后照旧硬链接成最终 `<id>.sqlite` 并落目录项。与 Node `Store` 基线一致，回退到 Node 也能直接打开。
- **既有 rollback 库：不迁移。** 在线切 `journal_mode` 需要独占访问，运行中的库没有安全窗口；离线批量改库会额外引入回退与取证风险。决定只在新建时设 WAL；既有库保持原样，靠下面的忙锁等待与 `runtime_busy` 归因运行。切流时 `backend/data/harness.sqlite.conversations/` 里已有的库**不**做 journal mode 改写。
- **运行期侧文件属正常。** 新建 WAL 库在运行中会有 `-wal/-shm`；P7/S3 的 checkpoint 与删除只适用于停机后、切流启动前的旧库，不得对运行中的 WAL 库执行删除。

**忙锁参数**

- 统一 `PRAGMA busy_timeout=5000`（5 秒），三处：
  1. Rust 写连接：`src/prototypes/sqlite-grant-transaction/src/sqlite.rs::open_existing`（`sqlite-new-task` / `team-runtime-host` / candidate / recovery 等共用）；
  2. Rust 只读 live reader：`src/prototypes/r5-sealed-api/src/main.rs::open_live_reader`（读会话库与根库）；
  3. Node worker 只读连接：`src/prototypes/team-runtime-host/context.mjs` 的 `node:sqlite`。
- **为什么是 5000ms**：宿主一次 `BEGIN IMMEDIATE` 只更新几条 JSON 列（毫秒级），并发冒烟里的锁碰撞是瞬时重叠；5s 足以吸收这类碰撞，同时保持有界——真实写者卡死超过 5s 时仍会以 `SQLite status 5: database is locked` 暴露，不会永久挂起调用方。没有采用无限 `busy_handler`，也没有用无限重试。

**错误归因（锁 ≠ 权限）**

- worker `pi-worker.mjs` 的 `isCurrent()` 改为三态：`true`（仍有效）/ `false`（确定失效）/ `undefined`（暂不可判定，忙锁）。暂不可判定抛 `runtime_busy`，不抛 `tool_permission`；`requireCurrent()`、工具闸门与 run 失败归因都走同一分类。
- Rust `team-runtime-host`：`busy_store_error()` / `store_failure()` 把 SQLite busy 归 `runtime_busy`；`workspace_prompt.rs`、`direct_tools.rs` 里原先“读库失败即 `tool_permission`”的分支已改。`trace::failure_code` 把 `runtime_busy` 映到 `runtime_error`，不是 `tool_error`/权限。
- 数据库错误不再被 `catch` 后静默当 false；锁错误只表示“暂时读不到”，不伪造越权结论。

**复测（2026-12-10，隔离宿主 + 假 provider，零外网）**

- `CC_SMOKE_JOURNAL=default`（不预切 WAL）：`tests/rust-concurrency-smoke.test.mjs` **32/32 PASS**；`summary-default-journal.json` 为 `passed:true`，`db-default-journal/*.sqlite` 实测 `journal_mode=wal`。
- 瞬时忙锁用例：独立连接 `BEGIN IMMEDIATE` 持写锁 1.5s，会话 S6 的 2 个派发仍 `finished`、`run_failed=0`、`system` 错误 0 条、agent_state 收尾 idle，约 1.78s 收敛。
- rollback 库归因回归：`tests/rust-sqlite-busy-classification.test.mjs` **2/2 PASS**（600ms 读锁等待后返回同一 scope；6s 长锁超时抛 `runtime_busy`，绝不抛 `tool_permission`）。

## 2. 切流步骤（S0–S9）

> 每一步都要留时间戳与命令输出；任一步失败即停，按第 3 节回退，不跳步、不边做边改计划。

### S0 冻结窗口与告知
- 老板批准维护窗口；暂停通过桌面按钮/CLI 发起的任何起停与聊天写入；公告"只读维护"。
- 记录基线快照（只读）：
  ```sh
  node src/interfaces/cli/main.mjs maintenance cutover-audit --db "$DB" > tmp/r6-release/audit-before.json
  for id in default $(sqlite3 "file:$DB?mode=ro" "SELECT value FROM records WHERE key LIKE 'conversation:%'" | jq -r .id); do
    curl --noproxy '*' -fsS "http://127.0.0.1:8765/api/v2/conversations/$id/state" > "tmp/r6-release/state-before-$id.json"
  done
  ```
  核对点：`audit-before.json` 的 `ready` 与各 `state-before` 的 tasks/events/messages 计数。
  失败即停：与 P5/P6 不符。

### S1 再确认空队列与端口归属
```sh
LAUNCHER status TeamHarness
/usr/sbin/lsof -nP -iTCP:8765 -sTCP:LISTEN
```
核对点：PID 与 S0 相同、单监听。
失败即停：出现第二实例或 PID 变化。

### S2 停旧（Node）
```sh
LAUNCHER stop TeamHarness
```
核对点：`lsof -nP -iTCP:8765 -sTCP:LISTEN` 无输出；`LAUNCHER status TeamHarness` 不再报 pids。
失败即停：10 秒后仍监听，或 launcher 报"端口被非本工程进程占用"（**不要**手工 kill，先查归属）。

### S3 checkpoint 清侧文件（为 Rust 启动）
```sh
for db in "$DB" "$DB".conversations/*.sqlite; do
  sqlite3 "$db" 'PRAGMA wal_checkpoint(TRUNCATE);'
done
find backend/data -name '*-wal' -o -name '*-shm' -o -name '*-journal'
```
核对点：checkpoint 均 `0|0|0`；`find` 无输出后，确认没有进程持有这些库，再删除可能残留的 0 字节侧文件。
失败即停：任一 checkpoint busy≠0、或 find 仍有侧文件（Rust 会拒绝 immutable open）。

### S4 停机后队列硬审计
```sh
node src/interfaces/cli/main.mjs maintenance cutover-audit --db "$DB" | tee tmp/r6-release/audit-after-stop.json
```
核对点：`ready:true`；四类非终结/运行/等待计数全 0（见 P6）。
失败即停：`ready:false` 或存在非终结派发/运行/等待。

### S5 切 launcher 映射（保留双 entries）
由**老板批准后**修改 `doc_project_startup/projects.json`：把 `command` 换成 Rust（见下），`entries` 保留 Node 与 Rust 两条。改前先 `cp doc_project_startup/projects.json tmp/r6-release/projects.json.before`。

`command` 目标形如（路径按 P0 实际发布目录替换；`--pi-node` 后的 Node 解释器用 `realpath $(command -v node)`）：
```json
"command": [
  "/usr/bin/env",
  "PI_MODULES_ROOT=/Users/ychyang/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works",
  "/Users/ychyang/Documents/TeamHarness/tmp/r6-release/bin/teamharness-r5-sealed-api",
  "serve-operations", "--approve-write-root",
  "/Users/ychyang/Documents/TeamHarness/backend/data/harness.sqlite",
  "/Users/ychyang/Documents/TeamHarness/tmp/r6-release/teamharness.r6.json",
  "/Users/ychyang/Documents/TeamHarness/src/interfaces/web/out",
  "8765",
  "/Users/ychyang/Documents/TeamHarness/tmp/r6-release/bin/teamharness-team-runtime-host",
  "/Users/ychyang/Documents/TeamHarness/tmp/r6-release/bin/teamharness-sqlite-manual-dispatch",
  "--pi-node", "/usr/local/bin/node"
],
"entries": ["src/interfaces/cli/main.mjs", "tmp/r6-release/bin/teamharness-r5-sealed-api"]
```
说明：
- `--approve-write-root` 后依次是 `主库 配置 Web导出 端口 宿主二进制 派发二进制`，最后可加 `--pi-node`；`--workspace-root`/`--workspace-identity` 由服务从配置 workspace 解析后传给宿主，不是顶层参数。
- `--enable-full-access` 只在老板明确批准 full-access 时追加；不加时 `full-access` 落 `workspace-write`。
- 配置路径必须是绝对规范文件；主库必须 `nlink=1` 且可写；Web 导出目录必须含 `index.html`。
- `tmp/r6-release/teamharness.r6.json` 是 P8 方案 B 的配置；若老板选方案 A（直接改正式配置的 `active`），此处写 `/Users/ychyang/Documents/TeamHarness/configs/teamharness.json`。
- 不要用 `python3 launcher ...` 之外的入口起停；不要手工 `nohup`。

核对点：`python3 -m json.tool doc_project_startup/projects.json` 通过；`diff` 只含 `command`/`entries` 预期改动。
失败即停：JSON 不合法、路径拼错、entries 少条。

### S6 启动 Rust（单写者）
```sh
LAUNCHER start TeamHarness --no-open
LAUNCHER status TeamHarness
```
核对点：
- `status` 返回 `ready:true`，`pids` 恰 1 个；
- `lsof -nP -iTCP:8765 -sTCP:LISTEN` 恰为这个 PID；
- `ps -o pid,ppid,pgid,lstart,command -p <PID>` 含 `serve-operations --approve-write-root`；
- `doc_project_startup/runtime/TeamHarness/service.log` 无 `sealed_store` / `operator must reconcile` / `runtime SQLite sidecar path mismatch` / `operator-approved Pi config ...`。
失败即停：`ready:false`、双监听、日志出现上述错误码（此时旧进程已停，立即按第 3 节回退到 Node）。

> 首次 Rust 启动会在**所有库**执行 2 条迁移（`audit_event`、`workspace_prompt_version`，各带 1 个索引），主库页数会上升。这是切流首笔真实写入，须在 S0 备份条件下接受并在观察记录中登记；回退到 Node 时 Node 必须容忍这些表（副本演练已验证）。

### S7 只读核对（写恢复前）
```sh
for path in /api/v2/state /api/v2/conversations; do curl --noproxy '*' -fsS "http://127.0.0.1:8765$path"; done
for id in default $(sqlite3 "file:$DB?mode=ro" "SELECT value FROM records WHERE key LIKE 'conversation:%'" | jq -r .id); do
  curl --noproxy '*' -fsS "http://127.0.0.1:8765/api/v2/conversations/$id/state"
  curl --noproxy '*' -fsS "http://127.0.0.1:8765/api/v2/conversations/$id/trace?recent=1&limit=200"
  curl --noproxy '*' -fsS "http://127.0.0.1:8765/api/v2/conversations/$id/permission"
  curl --noproxy '*' -fsS "http://127.0.0.1:8765/api/v2/conversations/$id/config"
done
curl --noproxy '*' -fsS "http://127.0.0.1:8765/api/v2/agent-library"
curl --noproxy '*' -fsS "http://127.0.0.1:8765/api/v2/audit"
```
核对点（与 S0 基线逐项比）：
- 每个会话的 tasks/events/messages 计数不减少；消息 id 序列与基线一致；
- `running/queued/dispatch_needs_check` 均为空（恢复写之前不应出现）；
- trace 的 next_cursor 不倒退；permission 三档、config `consistent:true`；
- 旧路径抽查返 410（如 `/api/tasks`、`/api/v2/tasks`）。
失败即停：任一历史丢失、任一 410 落成 200/400、任一 5xx 形态（Rust 实际不返 5xx，出现未知错误码按失败处理）。

### S8 老板批准恢复写入
- 技术门签收（独立复核人 + 数据与运维负责人）后，老板书面批准恢复写入。
- 恢复后第一条聊天由操作员值守；确认回执含 `message`/`task` id，`deferred:false`（或记录 `deferred:true` 的原因）。

### S9 浏览器只读核对
- 在 Chrome 打开 `http://127.0.0.1:8765/`，只读核对：默认会话历史、顶部会话下拉、右侧任务/事项/检索、权限面板、Agent 设置。
- **不要**在此期间用旧 API 或脚本写入。
- 失败即停：页面 404/空白、历史缺失、点对点面板为空（`state.messages` 必含 `direct/reply/handoff`）、权限面板报错。

## 3. 回退步骤（R0–R7）

### R0 回退触发条件（任一即回退，不"再观察一下"）
1. `LAUNCHER status` 非 `ready` 或 8765 无监听/多监听；
2. 任一被切流路由出现未登记错误码、或任何 5xx 形态、或连续 2 次探针失败；
3. 任一会话历史计数减少、消息 id 缺失、trace cursor 倒退；
4. 队列出现无法在 5 分钟内归零的 `pending/claimed/needs_check`；
5. 权限/成员工具 PATCH 不生效或撤权不取消旧派发；
6. 发现未知写入、或出现第二个写者；
7. 老板/独立复核人判定回退。

### R1 冻结写入
- 公告停写；不新发消息；记录回退开始时间与触发条件（写入 `tmp/r6-release/rollback.md`）。

### R2 用能识别新进程的映射停 Rust
```sh
LAUNCHER status TeamHarness        # 必须给出 pids
ps -o pid,ppid,pgid,lstart,command -p <PID>   # 必须是 tmp/r6-release/bin/teamharness-r5-sealed-api
LAUNCHER stop TeamHarness
```
- **禁止** `kill $(lsof -t -iTCP:8765)` 或按端口猜杀；`entries` 双条映射就是为此保留的。
- launcher 会先 SIGTERM 进程组、10 秒后 SIGKILL；宿主的 Node/Pi worker 是同一进程组，会一起停。

### R3 确认写权释放
```sh
/usr/sbin/lsof -nP -iTCP:8765 -sTCP:LISTEN      # 必须无输出
ls -la backend/data/.r5-writer-*.lock 2>/dev/null   # 锁文件可残留；用 lsof <lockfile> 确认无人持有
```
- 锁文件本身不删（不影响下次启动；删除前必须确认无进程持有）。

### R4 保住 Rust 新写入（同一份库，不换库）
Rust 与 Node 用的是**同一个** `backend/data/harness.sqlite` 及同一 `.conversations/`，回退**不拷贝、不恢复备份**，因此已提交的 Rust 写入原地保留。必须做：
```sh
for db in "$DB" "$DB".conversations/*.sqlite; do
  sqlite3 "$db" 'PRAGMA wal_checkpoint(TRUNCATE);'
done
node src/interfaces/cli/main.mjs maintenance cutover-audit --db "$DB" > tmp/r6-release/audit-rollback.json
```
- 若 checkpoint busy≠0：**不要删 WAL**；Node 可以带 WAL 打开，先回退再 checkpoint。
- 非终结派发必须先核对再启动 Node（**Node `serve` 启动会 `recoverTeamDispatch()`：只有 `pending` 会被重放**；`claimed`/`needs_check` 不重放，但会阻止 `cutover-audit` 通过）。先取库内真实状态：
  ```sh
  sqlite3 "file:$DB?mode=ro" "SELECT id,generation,agent,status,claimant_pid,session_id,context FROM team_dispatch WHERE status NOT IN ('finished','discarded') ORDER BY id;"
  sqlite3 "file:$DB?mode=ro" "SELECT coalesce((SELECT value FROM records WHERE key='control:run-generation'),'0') AS current_generation;"
  ```
  - `pending` 且 `generation == current_generation` → **会被 Node 重新认领并执行（重放，可能触发模型调用）**。若不希望重放，先停手报老板；经批准并备份该库文件后逐条登记并显式置 `discarded`：
    ```sh
    sqlite3 "$DB" "UPDATE team_dispatch SET status='discarded' WHERE status='pending' AND generation=<当前代次> AND id IN (<登记过的 id>);"
    ```
    代价：这些待派发不会再自动执行（用户消息仍在 `ledger_message`/`stream` 里，可人工重新发起）。这是**有意的丢弃**，须记录。`generation < current_generation` 的 `pending/claimed` 会被 Node 的 `discardBefore()` 自动置 `discarded`，也要登记。
  - `claimed` 且 `claimant_pid` 已不存活 → Node `recover()` 会置 `needs_check`，**不重放**；`claimed` 且 PID 仍存活 → 保持 `claimed`，**不重放**（先确认该进程已停，否则是双写者）。
  - `needs_check` → 保留原状，**不重放**，按 `docs/rust-cutover-gates.md` "未知副作用冻结、不自动重放" 人工核对。
  - Node CLI `api --path … --db …` **不调用 `recoverTeamDispatch()`**，只读查看不会重放；但其 `state` 视图只显示 `queued`（pending）、`running` 与 `dispatch_needs_check`，**不显示 `claimed` 行**，不能拿 `state` 当派发全量视图，必须用上面的 SQL 或 `cutover-audit`。
- `needs_check` 行不得自动重放：保留原状，按 `docs/rust-cutover-gates.md` "未知副作用冻结、不自动重放" 处理。

#### R4.1 非终态派发回退实测（2026-12-10，副本）

目的：证明 Node 原址复开时，Rust 遗留的 `pending`/`claimed`/`needs_check` 各自会不会被误重放，以及正确的回退前置。全程在 `tmp/p8f/` 副本上，随机端口 59531，未起停正式 `8765`、未触碰 `59431`。

- 样本：`tmp/p8f/work-g`（再拷为 `work-h`）；主库 `harness.sqlite` 的 `team_dispatch` 真实列
  `(id, generation, agent, context, status, claimant_pid, session_id)`，当前代次 `control:run-generation=0`。按真实列人为写三行：
  - `9001 / generation=0 / A / pending / claimant_pid=NULL / context={"prompt":"P8F nonterminal pending probe","taskId":null,"eventId":null}`
  - `9002 / generation=0 / B / claimed / claimant_pid=999999`（`ps -p 999999` 不存在）
  - `9003 / generation=0 / C / needs_check / claimant_pid=NULL`
- **Node CLI `api` 只读复开**（`config-node.json`，`network:false`）：
  - `state` 显示 `queued=[["A",{prompt…}]]`、`dispatch_needs_check=[9003:C]`、`running=[]`、`agents=A/B/C:idle`、`stream=21`、`messages=11`、`tasks=2`。
  - `claimed 9002` **不在 state 视图里**（既不 queued 也不 needs_check）——这正是不能只看 `state` 的原因。
  - 前后计数不变：`ledger_message=11`、`stream=21`、`records=20`、`sessions=3`、`runtime_trace=6`；`9001/9002/9003` 状态原样。**CLI 路径未重放**。
  - `maintenance cutover-audit`：`ready:false`（exit 2），default `dispatch={pending:1,claimed:1,needs_check:1}`、`blockers={dispatch_pending:1,dispatch_claimed:1,dispatch_needs_check:1}`；4 个保存库无阻断。
- **Node `serve` 启动复开**（同一副本、`config-pi-offline.json`、假凭据 env、`base_url=https://127.0.0.1:1/v1` 不可达回环，无外网）：
  - 首个可读 `state`：`queued=[]`、`running=[]`、`dispatch_needs_check=[9002:B,9003:C]`、`agents=A:error,B:idle,C:idle`、`stream=22`。
  - 库内：`9001` → `finished`，`claimant_pid=37980`（serve PID），`session_id=d9114d33-…`；`9002` → `needs_check`；`9003` → `needs_check`。`records 20→21`、`sessions 3→4`、`stream 21→22`；新增 `stream#22` 为 `system`「A 运行失败：TypeError: fetch failed」。
  - 即：**pending 被认领并执行了一次**，执行确实发起了 1 次 provider 请求（目标 `127.0.0.1:1`，连接失败；未出外网、无真实模型调用）。`claimed(dead)` 与 `needs_check` **没有被重放**。
  - 停止 serve 后 checkpoint + 清侧文件，再 `cutover-audit`：`ready:false`（exit 2），default `dispatch={pending:0,claimed:0,needs_check:2,finished:1}`、`blockers={dispatch_needs_check:2}`；保存库无阻断。
- 结论：**Node 复开对非终态派发不是一律保守**——`pending` 会重放，`claimed`(dead→needs_check)/`needs_check` 不会。回退前必须先把 `pending` 逐条登记并决定 `discarded` 或接受重放；`claimed`/`needs_check` 保留人工核对，不能靠启动探测。证据：`tmp/p8f/evidence/dispatch-g-*.{txt,json,log}`、`serve-state-*.json`。

#### R4.2 保存库 / 过期代次 / 存活认领 三态补充实测（2026-12-10，副本）

> 只补 R4.1 没覆盖的三类；不重写上面的段落。副本与上一轮同源（`tmp/p8f/copies`）；**未重建任何二进制**，这三组只测 Node 复开（不启动 Rust 服务），随机端口 59532–59535，假凭据 + `base_url=https://127.0.0.1:1/v1` 不可达回环；未起停 8765、未触碰 59431。

| 场景 | 造数（真实列） | Node CLI `state` 视图 | serve 前 → 后 SQL | 计数变化 | 重放 / provider |
|---|---|---|---|---|---|
| **保存会话库** | `work-i` 的 `ba745b17-…sqlite`（`conversations/`），当前代次 1；`9201 A pending(gen1)`、`9202 B claimed(claimant_pid=999999，已确认不存在)`、`9203 B needs_check(gen1)`；A/B 均为 `ledger_roster` 成员 | saved state：`queued=[A]`、`needs_check=[9203:B]`、`running=[]`；**claimed 9202 不显示** | `9201 pending → finished`（`claimant_pid=43027`、`session_id=83afdae1-…`）；`9202 claimed → needs_check`；`9203 needs_check → needs_check` | `ledger_message 50→50`；`stream 76→77`；`records 31→32`；`sessions 26→27`；`runtime_trace 406→408`；新增 `stream` 为「DeepSeek-A 运行失败：TypeError: fetch failed」 | **pending 重放一次**；1 次 provider 尝试（回环 `127.0.0.1:1`，失败，零外网）；`claimed/needs_check` 不重放。`cutover-audit`：前 `pending=1/claimed=1/needs_check=1` ready:false；后 `pending=0/claimed=0/needs_check=2/finished=8` ready:false |
| **pending 代次过期** | `work-j` 主库：`control:run-generation=1`；`9301 A pending(gen0)` | `queued=[]`、`needs_check=[]`、`running=[]`——**过期 pending 在 state 里完全不可见** | `9301 pending(gen0) → discarded`（由 `discardBefore(1)` 在调度前自动置） | `ledger_message 11→11`；`stream 21→21`；`records 21→21`；`sessions 3→3`；`runtime_trace 6→6` | **不重放、无 provider 尝试**。`cutover-audit`：前 `pending=1` ready:false；后 `pending=0/discarded=1` **ready:true** |
| **claimed 且 PID 存活** | `work-k` 主库：`9401 A claimed(gen0)`，`claimant_pid=43920`（独立 `sleep 300`，实测存活） | `queued=[]`、`needs_check=[]`、`running=[]`——**claimed 在 state 里不可见** | serve 后仍为 `claimed / claimant_pid=43920`；随后 kill sleep，再起 serve → `claimed` 转 `needs_check`，`claimant_pid` 保留 | 两次 serve 均 `ledger_message 11→11`、`stream 21→21`、`records 20→20`、`sessions 3→3`、`runtime_trace 6→6` | **不抢认领、不重放、无 provider 尝试**；但 claimed 会阻塞 `cutover-audit`（`claimed=1` ready:false），转 `needs_check` 后仍阻塞（`needs_check=1`） |

**回退前置是否要扩充：要，至少四条。**
1. **逐库查，不能只查主库 `$DB`**：R4 上面的 SQL 只覆盖主库；回退前必须对主库和 `$DB.conversations/*.sqlite` 每个保存库各跑一遍（保存库的 `control:run-generation` 可能是 1，与主库不同；实测 `ba745b17` 就是 gen=1）。可直接用 `maintenance cutover-audit --db "$DB"` 一次覆盖全部库，但 `cutover-audit` 只报计数，不报 `claimant_pid`，仍需逐库 SQL。
2. **pending 要按各库代次判**：`generation == 当前代次` 的 pending 会被 Node serve 重放（保存库同样如此）；`generation < 当前代次` 的 pending 会在 serve 启动时被 `discardBefore()` 置 `discarded`，**不重放但也不会执行**——用户消息仍在 ledger，须按“有意丢弃”登记，不能当“自动恢复”。
3. **claimed 先看 `claimant_pid` 是否存活**：存活 → 先确认并停掉该进程，否则 Node 启动即为双写者风险；Node 不会抢这条认领。不存活 → Node 自动转 `needs_check`，仍不重放。转成 `needs_check` 后必须人工核对，`cutover-audit` 才可能 ready。
4. **`state` 不是派发全量视图**：它只显示当前代次的 `pending`（`queued`）与 `needs_check`；`claimed` 和旧代次 `pending` 都不可见（三类实测均验证）。回退判定必须以逐库 SQL + `cutover-audit` 为准。

证据：`tmp/p8f/evidence/dispatch-i-*`（保存库）、`dispatch-j-*`（过期代次）、`dispatch-k-*` / `dispatch-k2-*`（存活认领）；各目录含 `*-before.txt`、`*-after-cli.txt`、`*-after-serve.txt`、`*-audit-*.json`、`*-state-*.json`、`*-serve.log`。

### R5 切回 launcher 映射
- 把 `doc_project_startup/projects.json` 的 `command` 恢复为切流前原样（备份在 `tmp/r6-release/projects.json.before`），`entries` 仍留双条。
- 核对 `python3 -m json.tool` 与 `diff`。

### R6 启动 Node 并核对
```sh
LAUNCHER start TeamHarness --no-open
LAUNCHER status TeamHarness
/usr/sbin/lsof -nP -iTCP:8765 -sTCP:LISTEN
```
核对点：单 PID；`/api/v2/state` 与各会话 state 的历史计数 ≥ 切流前基线 + Rust 期间新增；`replayed` 不重复；trace cursor 不倒退；权限面板可读。
失败即停：历史丢失或出现重复消息 → 冻结写入，按 §4 的"未知副作用"处置。

### R7 观察回退后状态
- 按第 4 节同一套指标观察 ≥30 分钟；确认无重复派发、无丢失；老板批准后解除维护。

**丢数据声明**：按 R4 原地回退，已提交的 Rust 写入不丢；可能丢的只有（a）未提交事务（SQLite 回滚）、（b）被显式 `discarded` 的待派发（有意）、（c）若库损坏而必须用备份恢复时，备份之后的全部写入。若发生 (c)，必须用 `audit_event` 与备份差异人工重建，报老板，**不得自动重放**。

## 4. 观察期

- 时长：**90 分钟**（建议；切流前由老板在书面方案中最终确定，未定即该项不通过）。检查点：T+5、T+30、T+90 分钟，T+90 由独立复核人 + 数据与运维负责人判技术通过，老板判业务通过。
- 探针（每 60 秒，只读）：
  ```sh
  curl --noproxy '*' -s -o /dev/null -w '%{http_code} %{time_total}\n' http://127.0.0.1:8765/api/v2/state
  ```
  并每 5 分钟抓一次各会话 `state` 的计数快照。
- 观察指标与阈值：
  | 指标 | 采集 | 阈值 / 异常处置 |
  |---|---|---|
  | 进程存活与单实例 | `LAUNCHER status`、`lsof` | `ready:true` 且单 PID；出现重启或第二实例 → 回退 |
  | 接口错误 | 探针状态码 + `service.log` 中的 `error` 码频次 | 任何 5xx 形态（Rust 不返 5xx，出现即异常）；400 的错误码出现未登记项；连续 2 次探针失败 → 回退 |
  | 会话历史 | 各 `conversations/:id/state` 的 tasks/events/messages 计数、消息 id | 只增不减；任一会话减少或 id 断档 → 回退 |
  | 审计流 | `GET /api/v2/audit?after=<cursor>` | 权限/配置/工具类写操作后应有新事件；缺失 → 回退核对 |
  | 队列异常 | `state.queued/running/dispatch_needs_check` + `cutover-audit` | 运行结束 5 分钟内归零；卡住 → 回退 |
  | 重放 | 同 `request_id` 重发 | 必须 `replayed:true` 且不新增任务/消息；否则回退 |
  | 启动日志 | `doc_project_startup/runtime/TeamHarness/service.log` | 不得出现 `sealed_store`、`operator must reconcile`、`runtime_outcome_unknown`、`network:`、`sealed_store:` 等错误码 |
  | 权限 | `.../permission`、`.../agents/:agent/settings` | 三档枚举与工具集与切流影子一致；撤权必须取消在途执行（`docs/harness-permissions.md`）|
- 判定：技术通过由独立复核人 + 数据与运维负责人签；业务通过由老板签。观察期内任何一项触发 R0 条件，立即回退。

## 5. 不覆盖清单（这次切流不解决）

1. **旧 API 退役落地**：本切流期 Rust 返 410；Node 现役实现保留作 oracle 与回退，不删、不改。52 条映射本次只实测 9 条 GET，其余仍按单元测试 + 后续逐路径复核。
2. **`runtime_trace` 写入**：未迁；切流后新 trace 事件是否落盘未验证，`/trace` 只能读历史。观察期不得把 trace 缺失当通过。
3. **provider/Pi 归属**：仍由 Node worker 承载；本次不评测 401/超时/截断语义，也不重写 Pi。
4. **`var/data`**：仍未使用；切流继续用 `backend/data/harness.sqlite`。
5. **性能、并发、多实例、多机**：不覆盖吞吐/并发上限/多实例写者。
6. **权限的在线执行面**：离线影子只验了投影与枚举；真实 provider 下的撤权/取消/在途派发需另行验收。
7. **pending/claimed/needs_check 的真实副本往返**：本次只有合成库证据（`tests/r6-rollback/`）；切流回退流程已按"先处置再启动 Node"写死，但该形态未在真实副本上实测。
8. **浏览器 UI 的完整回归**：只做 S9 只读核对，不做写路径 UI 验收。
9. **数据迁移/格式转换**：不迁库、不换 schema（Rust 首启迁移除外，已登记）。
10. **安全审计、OS 沙箱、凭据轮换**：不覆盖。

## 6. 副本与证据（本次演练）

- 副本根：`tmp/p8-cutover/`；一致副本：`tmp/p8-cutover/copies/`；工作副本：`work-a/`、`work-b/`、`shadow-a/`、`shadow-b/`；2026-12-10 修复后重跑用的新副本：`work-c/`（offline 轮）、`work-e/`（pi 轮）。每次重跑都**从 `copies/` 新拷一份**，不碰正式库、不碰 8765、不碰 59431。
- 一致备份用 SQLite backup API（只读连接 `.backup`），**未用** `cp hot.sqlite`；`cp` 主文件对 `01e8…` 会得到 0 表的空库（`integrity_check` 仍报 ok），对 `c8dc…` 丢 2 条消息/2 条 stream。
- 证据索引：`tmp/p8-cutover/evidence/p8-evidence.md`；修复前快照：`tmp/p8-cutover/evidence/pre-fix-shadow-20261210/`；修复后原始数据：`shadow-raw-offline.json`、`shadow-raw-pi.json`、`shadow-summary-offline.json`、`shadow-summary-pi.json`；其余：`source-before/after/final.json`、`copies.json`、`rust-write-a.json`、`work-a-*`、`node-reopen-a/`、`node-write-b/`、`build-final-sha256.txt`。
- 复跑脚本：`tmp/p8-cutover/{backup.sh,collect-metadata.sh,snapshot-source.sh,snapshot-copies.sh,clean-sidecars.sh,rust-write-a.mjs,node-reopen-a.sh,shadow-compare.mjs,analyze-shadow.mjs}`。

P10 重跑命令（2026-12-10 实测；`<mode>` 取 `offline` 或 `pi`，pi 轮须给 Node 侧也带假密钥环境变量，否则两侧凭据判定不同）：

```sh
ROOT=/Users/ychyang/Documents/TeamHarness; cd "$ROOT"
# 0) 同一份源码构建三件套（构建目录跑完即清）
CARGO_TARGET_DIR=$PWD/tmp/p8s-target ~/.cargo/bin/cargo build --offline --locked \
  --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
CARGO_TARGET_DIR=$PWD/tmp/p8s-target ~/.cargo/bin/cargo build --offline --locked \
  --manifest-path src/prototypes/team-runtime-host/Cargo.toml
CARGO_TARGET_DIR=$PWD/tmp/p8s-target ~/.cargo/bin/cargo build --offline --locked \
  --manifest-path src/prototypes/sqlite-manual-dispatch/Cargo.toml
# 1) 从一致副本新拷一份并清侧文件（serve-operations 拒绝已有 -wal/-shm）
cp -a tmp/p8-cutover/copies tmp/p8-cutover/work-p10
sh tmp/p8-cutover/clean-sidecars.sh tmp/p8-cutover/work-p10
# 2) 影子核对（端口任取空闲值；offline 轮 59477/59478，pi 轮 59479/59480）
TEAMHARNESS_P8_FAKE_KEY=p8-not-a-real-credential node tmp/p8-cutover/shadow-compare.mjs \
  59479 59480 pi work-p10 tmp/p8s-target/debug
node tmp/p8-cutover/analyze-shadow.mjs pi
# 3) 判读：shadow-summary-pi.json 中 /state 两侧 messages 条数与类型集合一致；
#    差异只允许 P10 已登记项。判读后清理构建目录：
rm -rf "$ROOT/tmp/p8s-target" "$ROOT/tmp/p8-cutover/work-p10"
```

## 7. 本次演练发现（按阻断性排序）

1. **已修复 · 未登记读差异**：Rust `/api/v2/state` 原用 `kind NOT IN ('direct','reply')` 过滤掉点对点消息（`src/prototypes/r5-sealed-api/src/state.rs`），同库同会话 33 vs Node 50；前端 `src/interfaces/web/components/harness/work-trace.tsx` 的「点对点」面板正是从 `state.messages` 筛 `direct/reply/handoff`。现已去掉 kind 过滤，与 Node `ledger.listMessages({limit:200})` 同口径：2026-12-10 重跑影子，两个 `/state` 路由两侧均 50 条、类型集合与逐字段一致；私信可见性（收件人边界、发送者排除、正文不入共享 FTS 检索）仍由 `team-runtime-host` 的 `direct_tools.rs`/`chat_tools.rs` 与 `appendMessage` 的 indexText 规则负责，本次未改。回归：`tests/r5-state-message-visibility.test.mjs`。
2. **阻断 · 配置不可启动**：正式配置 `active=proposed`（`network:false`），`serve-operations --pi-node` 实测拒绝（`operator-approved Pi config must be valid and its active profile ready`）。须老板裁定改 `active` 或给 approved 配置副本。
3. **需签收 · 首启迁移**：Rust 首启在每个库建 `audit_event`、`workspace_prompt_version`（各带索引，共 4 个对象），页数上升；影子因此不是零写。
4. **需登记 · 无 5xx**：Rust 错误统一落 400（除 404/410），观察期不能用 5xx 做健康指标。
5. **已实测可用**：410 退役映射（9 条 GET + 52 条表单元测试）、权限三档枚举、会话 config、audit 读入口、Rust 写后 Node 原址复开。
6. **构建不稳**：演练期间源码被并发修改并一度编译失败；切流构建必须重新冻结、记 SHA、并在构建后确认源码未再变动。
7. **已登记 · offline 轮 presets 差异（非语义，2026-12-10 重跑补充）**：`GET /api/v2/conversations` 的 `presets` 在 offline 轮两侧不一致——Rust 读 `config-fixture-offline.json`（离线守卫要求 preset profile `tools:[]`），Node 读 `config-offline.json`（`tools` 10 个），加上 Rust `serde_json` 按 key 排序，故表现为数组序 + `tools` 内容差异。这是离线夹具用两份配置的既有产物，修复前即存在；**pi 轮两侧同用 `config-pi-offline.json` 且 presets 来自宿主，该路由逐字段一致**。属非语义差异，登记不改代码；切流门以 pi 轮为准。
8. **已修复 · 并发 journal/忙锁（2026-12-10 复测通过）**：Rust 新建会话库原为 rollback/delete，与 Node WAL 不一致；并发冒烟下宿主报 `SQLite status 5: database is locked`，worker 还把瞬时锁误判成 `tool_permission`。已改为新建即 WAL + 全链路 5s `busy_timeout` + 忙锁归 `runtime_busy`；`CC_SMOKE_JOURNAL=default` 32/32 PASS，瞬时锁用例 2 派发 `finished`、0 `run_failed`。策略与参数见 §1.1，证据见 `docs/rust-cutover-evidence.md` 第 4 条。

## 8. 签收表

| 项 | 签收人 | 日期 | 备注 |
|---|---|---|---|
| 本 Runbook | 老板 | 待签 | 切流前定稿；观察期时长与指标须一并签 |
| P0 构建冻结（三件套 + JS + Web SHA） | 独立复核人 | 待签 | 切流当次有效 |
| P6 空队列审计 | 数据与运维负责人 | 待签 | 停机后执行 |
| P8 配置可启动 | 老板 + 独立复核人 | 待签 | 先裁定 active/配置方案 |
| P10 影子差异（含 direct/reply） | 独立复核人 | 待签 | 2026-12-10 修复 `/state` 后重跑：pi 轮 0 未登记差异、两个 `/state` 50/50 逐字段一致；待复核人对照 §6 命令复跑后签收 |
| R6 技术门 | 独立复核人 + 数据与运维负责人 | 待签 | 回退演练 + 观察期方案 |
| R6 业务门（切流） | 老板 | 待签 | 技术门之后 |

## 9. 冻结构建（2026-12-10 P8F 复核，当前源码）

> 本节是**复核用冻结构建**，不替代 §1 的 P0：切流当次仍须从同一份源码重建三件套并重记 SHA。源码在 P8 演练之后又改过（权限三档、审计、提示词版本化、派发失败收尾、`/state` 的 `direct/reply` 过滤），旧构建（`tmp/p8-cutover/build-final/`）的演练结论不能直接沿用。

- 构建命令（工程根 `ROOT=/Users/ychyang/Documents/TeamHarness`，目标目录固定为 `tmp/p8f/target`）：
  ```sh
  export CARGO_TARGET_DIR=$PWD/tmp/p8f/target
  for c in r5-sealed-api team-runtime-host sqlite-manual-dispatch; do
    ~/.cargo/bin/cargo build --offline --locked --manifest-path "src/prototypes/$c/Cargo.toml"
  done
  ```
- 构建结果：2026-12-10 20:54:31–20:54:44（Asia/Shanghai），exit 0；cargo 1.99.0 / rustc 1.99.0；dev（debug，未优化+debuginfo）profile。

| 二进制（`$ROOT/tmp/p8f/target/debug/`） | 字节 | SHA-256 |
|---|---:|---|
| `teamharness-r5-sealed-api` | 9,216,376 | `d85d7abc475c41e89fcae7bfd36d73c8ca723baab5beb72ada0483225de9d917` |
| `teamharness-team-runtime-host` | 11,716,224 | `f449a52274f3a212b4af1d125d61bcc7713c9a2978ebd181521b251a96eefe40` |
| `teamharness-sqlite-manual-dispatch` | 615,328 | `b2a7ca7499f7124a4b5a4173c5007e00896393ca3d828659d20da4d1318b7fd1` |

| 锁文件（`--locked` 实际使用） | SHA-256 |
|---|---|
| `src/prototypes/r5-sealed-api/Cargo.lock` | `4d9cd0763de743b437936c0c649b12f55916a6abfca0fe59a65a598400e66f99` |
| `src/prototypes/team-runtime-host/Cargo.lock` | `82d0bd525a291b1e452af37b285a76c86d09ddd031e69512496915fec6898be3` |
| `src/prototypes/sqlite-manual-dispatch/Cargo.lock` | `2751ea68032582c66a40b79334c109eedbd40eb0020f968f25238c478c9c904b` |

- 源代码清单摘要：`src/prototypes/**`（排除 `target/`）`.rs` 75 个 + `.mjs` 19 个 = **94 个文件、14,382 行**；逐文件 sha 清单 `tmp/p8f/source-list.txt`，清单摘要 `eb6f137487f6ddc37603949996cbf5c9437d7d8ed24fd052aad6e4852a60aea6`；构建前后清单摘要相同（构建期间源码未变）。
- 机器可读清单：`tmp/p8f/build-manifest.json`（含路径、sha256、字节数、构建时间、锁与源清单摘要）。
- 注意：① 二进制运行时会加载源码树的 JS（`src/infrastructure/config.mjs`、`src/prototypes/team-runtime-host/*.mjs` 等），**只冻结二进制不等于冻结行为**；② 本次为 debug 构建，若切流包要求 release 须另建并重记 SHA；③ 构建产物只在 `tmp/p8f/target`，未写入任何发布目录。

## 10. 已登记差异（P10，2026-12-10 重跑）

> 本节承接 §1 P10：**D-01–D-05 是既有登记，只做汇总，不重开判定；D-06–D-10 是本次追加的 5 条**。判定口径：只登记"新增端点/新增能力/更严格校验/既定退役/非语义序差"；真正的共享语义回退不得登记成"可接受"。

### 10.1 重跑条件与结果

- 副本：`tmp/p8f/work-f`，从 `tmp/p8f/copies` 新拷一份后 `sh tmp/p8f/clean-sidecars.sh tmp/p8f/work-f`；不是正式库，不是 `cp` 热库。
- 构建：`tmp/p8f/target/debug` 的 20:54 冻结构建（三件套，未重新构建；SHA 见 §9）。
- 端口：Rust `59521` / Node `59522`（随机空闲值）；`config-pi-offline.json`，Node 侧带同一假凭据环境变量。
- 命令：
  ```sh
  TEAMHARNESS_P8F_FAKE_KEY=<假值> node tmp/p8f/shadow-compare.mjs 59521 59522 pi work-f
  node tmp/p8f/analyze-shadow.mjs pi
  ```
- 结果：**33 条路由，28 条 DIFF，5 条完全一致；未登记 0**。28 = 23 条既有登记/非语义（9 退役 410、2 权限口径、2 `/config` 200/404、2 settings 字段、8 仅键序/数组序）+ 5 条本次新增（D-06–D-10）。
- `/state`：default 两侧 11/11，saved `ba745b17-…` 两侧 50/50；消息 id 序列与类型集合一致。
- 证据：`tmp/p8f/evidence/shadow-raw-pi.json`、`shadow-summary-pi.json`、`shadow-analysis-f.txt`（本轮重跑）；旧快照 `shadow-analysis-pi.txt`。

### 10.2 已登记差异表

| 编号 | 路由 / 差异 | 性质 | 前端是否依赖 | 切流后影响 | 结论 / 依据 |
|---|---|---|---|---|---|
| D-01 | 9 条退役旧入口：`GET /api/v2/{roster,tasks,events,messages}`、`/api/config`、`/api/ready`、`/api/tasks`、`/api/sessions`、`/api/team` → Rust 410 / Node 200 或 404 | 既定退役契约（共享语义按设计变更） | 既有项，本次不改 | 旧客户端收到 `410 retired` + replacement；Node 现役实现保留作 oracle/回退 | **已登记**：`docs/rust-legacy-retirement.md` 52 项表；不是回归。 |
| D-02 | `GET …/permission` ×2：Rust `mode=workspace-write`、`available_modes` 3 项并带 `granted/denied/full_access` 等字段；Node `mode=legacy`、1 项 | 权限模型升级（新增能力） | 既有项，本次不改 | 权限面板按 Rust 三档显示；Node 回退后面板降级 | **已登记**（§1 P10 / §7）；本次未改。 |
| D-03 | `GET …/config` ×2：Rust 200 / Node 404 | 新增能力（Node 无路由） | 既有项，本次不改；前端对 404 已做降级 | Rust 提供只读会话配置；Node 无 | **已登记**；可接受。 |
| D-04 | `GET …/agents/:agent/settings` ×2：Rust 新增 12 字段（`active_tools`/`granted_tools`/`permission_mode`/`writable*` 等），Node 独有 `agents_md`（顶层与 `defaults` 各 1 处） | 新增能力 + 投影差异 | 既有项；前端不读 `agents_md`（见 10.3 零命中） | 成员工具面板可正常降级 | **已登记**；本次未改。 |
| D-05 | 仅键序/数组序 8 条（7 条 200/200 逐字段一致但 canonical 不同 + `agent-library.profiles` 顺序） | 非语义 | — | 无 | **已登记**；以 canonical 比较为准，不改代码。 |
| **D-06** | `GET /api/v2/audit?limit=20`：Rust 200 `{events:[],next_cursor:0,session:"default"}` / Node 404 `not_found` | **新增能力**（Node 无此路由；Rust P7 审计读入口） | **否**：`grep -rn "audit" src/interfaces/web/{app,components,lib} --include=*.ts --include=*.tsx --exclude-dir=node_modules` → **0 命中** | 切流后审计读入口从无到有；§4 观察期 `GET /api/v2/audit?after=<cursor>` 可用。回退 Node 后该路由 404，不是新增回归 | **可接受，不改 Node**。无前端消费者；将来若前端接审计面板，须对 Node 回退期的 404 做降级。 |
| **D-07** | `GET /api/v2/conversations/:id/audit?limit=20`：Rust 200（`session` 为会话 id）/ Node 404 | **新增能力**（会话级审计读入口） | **否**：同 D-06，前端 `audit` **0 命中** | 与 D-06 相同，按会话隔离；回退 Node 后 404 | **可接受，不改 Node**。 |
| **D-08** | `GET …/agents/:agent/workspace-prompt`：P8F 审计时 Rust 400 `{error:"sealed_store",message:"prompt_target_missing: 会话没有显式配置…"}` / Node 404（**修复后**顶层码为 `prompt_target_missing`） | **新增能力**（Node 无路由；Rust workspace 提示词版本化读入口）。400 是"目标未声明"校验，不是 Node 行为变更 | **否**：`grep -rn "workspace-prompt" src/interfaces/web/{app,components,lib} --include=*.ts --include=*.tsx --exclude-dir=node_modules` → **0 命中** | 只有新增的提示词版本 UI/CLI 会调用；无显式 `workspace_prompt[agent]` 的会话按设计 400。目标未声明统一返回 400 + `prompt_target_missing`（与工具侧同码）；真 IO/路径类拒绝保持原码。**已修为 `prompt_target_missing`，登记保留** | **可接受（新能力）**；顶层错误码已修，回归 `node --test tests/d08-prompt-target-missing.test.mjs`。 |
| **D-09** | `GET …/agents/:agent/workspace-prompt/versions/1`：Rust 400（同一 `prompt_target_missing`）/ Node 404 `会话 API 路径不存在` | **新增能力**；且校验顺序是"先目标、后版本"，目标缺失时 v1 也 400 而非版本不存在 404 | **否**：同 D-08，`workspace-prompt` **0 命中** | 新路由，无消费者；目标存在后才会区分版本 404 | **可接受（新能力）**；顶层码随 D-08 一并修为 `prompt_target_missing`，登记保留。 |
| **D-10** | `PATCH …/agents/:agent/settings` 空 body `{}`：Rust 400 `{error:"config",message:"仅接受 tools 数组或 null"}` / Node 200（写空 override 并回投影） | **共享语义变更（更严格校验）**：Rust 只接受恰好一个 `tools`（数组或 `null`）；Node 还接受 `{}`、`{agents_md}`、`{tools,agents_md}` | **现役前端只发 `{tools}`**：`src/interfaces/web/lib/harness-api.ts:378-380`、`src/interfaces/web/components/harness/member-tools.tsx:39`。其它调用方见 10.3：`scripts/` **0 命中**；`tests/` 无空 body（只 `{tools: []}` / `{tools: ['write']}` 等）；`agents_md` 在 `src/interfaces/web` 与 `scripts/` 均 **0 命中** | 现役前端正常；空 patch 从"200 no-op/写空 override"变 400；`agents_md` PATCH 从可用变 400。`docs/API.md:9` 原先写 PATCH 接受 `tools` 和 `agents_md`，**已同步为只接受单个 `tools`**（切流后对外即此严格契约） | **对本次前端切流可接受**（无其它调用方；拒绝空 patch 比 Node 写空 override 更安全）。**文档已按选项一修正**（`docs/API.md` 只接受 `{tools}`）；`agents_md` 兼容不补，切流后对外就是更严的契约，前端已确认不受影响。 |

### 10.3 D-10 调用方 grep 证据

范围：`src/interfaces/web`（排除 `node_modules`/`out`）、`scripts/`、`tests/`。原始输出：`tmp/p8f/evidence/task-a-callers.txt`。

- **前端命中（全部是 `{tools}`）**：
  - `src/interfaces/web/lib/harness-api.ts:355`：`const memberTools = (agent) => .../agents/${agent}/settings`；
  - `src/interfaces/web/lib/harness-api.ts:378-380`：`updateMemberTools` → `{method: "PATCH", body: JSON.stringify({tools})}`；
  - `src/interfaces/web/components/harness/member-tools.tsx:39`：`await api.updateMemberTools(agent, tools, signal)`。
- **`scripts/` 零命中**：`grep -rn "agents/.*/settings|agents_md|/audit|workspace-prompt" scripts` → 0。
- **`tests/` 无空 body**：`grep -rn "agents/.*/settings|agents_md" tests` 命中 17 行，但 PATCH 只有 `{tools: []}`（`tests/p6-session-config-http.test.mjs:229`）与 `{tools: ['write']}`（`tests/conversations.mjs:250`）等；空 `{}` PATCH **0 命中**。
- **`agents_md`**：`src/interfaces/web` 0、`scripts/` 0；`tests/conversations.mjs:77-128` 有 `{agents_md}`，但那是 Node 应用层 `handle.app.dispatch`（Node oracle 测试），不是 HTTP 调用方，也不能在 Rust 切流后代表外部调用。
- **`audit` / `workspace-prompt`**：前端两处均 **0 命中**（见 D-06–D-09）。

## 附录 A：`cutover-audit` 对 Rust 写过的库是否可用（2026-12-10 实测）

回退与停机门都依赖 Node 的 `maintenance cutover-audit`。它对 **Rust 候选写过的库**是否还能读，直接决定回退流程成不成立，故单列实测结论：

- 做法：把验收台（Rust，`59431`）的主库与保存会话库用 `sqlite3 ".backup"` 拷到 `tmp/audit-compat/`，再跑 `node src/interfaces/cli/main.mjs maintenance cutover-audit --db tmp/audit-compat/harness.sqlite`。
- 结果：**可用**。输出 `ready: true`，`dispatch` 显示 `pending 0 / claimed 0 / needs_check 0 / finished 2`，`agents.idle 2 / running 0`，`runs` 全零。
- 说明：Rust 首启新建的 `audit_event` / `workspace_prompt_version` 两张表**不影响**该审计命令；它按已知表名取数，遇到未知表不会报错。
- 边界：只对**副本**跑过，未在正式库上跑；审计要求停机 + checkpoint 后的快照库，运行中直接跑会因 WAL/锁不符合口径。

结论：回退门的工具链在"Rust 写过的库"上仍然成立，不需要为它单独移植到 Rust。

## 11. 切流包构建与自检（2026-12-10 新增）

> **窗口纪律（硬性）**：切流时必须用**本次切流窗口内、从同一份源码重新构建**的包；**不得复用演练包**（`tmp/p8f/`、`tmp/p8-cutover/` 等）或任何旧 SHA 的构建。演练构建只作 P8F 证据，不作为切流输入。包与账本只能证明"构建与打包一致"，不替代 §1 前置检查表、§4 观察期与 `docs/rust-cutover-gates.md` 的业务/技术门。

### 11.1 两条命令

```sh
cd /Users/ychyang/Documents/TeamHarness

# 1) 构建：源码清单 → 三件套构建（--offline --locked）→ 拷二进制 → 打快照 → 写 manifest → 自检
node scripts/build-cutover-package.mjs --out tmp/cutover-package

# 2) 独立校验：只读，解包到系统临时目录，校验完即删
node scripts/verify-cutover-package.mjs --out tmp/cutover-package
```

- 脚本只依赖 Node 内置模块 + 系统 `tar`；`cargo` 依次按 `$CARGO`、`PATH`、`~/.cargo/bin/cargo` 解析，找不到即失败。
- 构建固定命令：`cargo build --offline --locked --manifest-path src/prototypes/<crate>/Cargo.toml --target-dir <out>/target`；crate 为 `r5-sealed-api`、`team-runtime-host`、`sqlite-manual-dispatch`（实际二进制名为 `teamharness-` 前缀）。
- `<out>` 已存在且非空时拒绝覆盖；确认要覆盖加 `--force`（会先删旧目录）。

### 11.2 产物清单

| 路径 | 内容 |
|---|---|
| `<out>/bin/teamharness-r5-sealed-api` | `r5-sealed-api` 二进制（debug） |
| `<out>/bin/teamharness-team-runtime-host` | `team-runtime-host` 二进制（debug） |
| `<out>/bin/teamharness-sqlite-manual-dispatch` | `sqlite-manual-dispatch` 二进制（debug） |
| `<out>/source-snapshot.tar.gz` | 源码快照：`src/**`、`configs/*.example.json`、`scripts/**`、`tests/` 的 Rust 相关脚本 |
| `<out>/manifest.json` | 机器可读账本（字段见 11.3） |
| `<out>/source-inventory.json` | 构建前 `src/` 逐文件：路径 + sha256 + 字节数 + mtime + 行数 |
| `<out>/snapshot-inventory.txt` | 快照逐文件清单：`<sha256>  <bytes>  <path>` |
| `<out>/target/` | 本次 cargo 目标目录（留作审计，不发布） |

快照**不含**：`node_modules/`、`out/`、`.next/`、`target/`、`.git/`、`backend/data/`、`auth_tokens.json`、`.env*`、`*.sqlite*`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`id_rsa*/id_ed25519*`、`credentials/`、`.netrc/.npmrc/.pypirc`。`configs/teamharness.json` 是部署侧实配，也不进包，只带 `configs/*.example.json`。

### 11.3 manifest.json 关键字段

- `binaries[]`：每个二进制的 `crate`、`name`、包内相对路径 `bin/<name>`、`bytes`、`sha256`、构建产物 mtime（共 3 条）。
- `cargo_locks[]`：三份 `Cargo.lock` 的 `crate`、相对路径、`sha256`、`bytes`（共 3 条）。
- `source`：构建前 `src/` 的文件数、总字节数、总行数、清单摘要 `inventory_digest`；`post_build` 复记值；`unchanged_during_build`（必须为 `true`）。
- `snapshot`：`sha256`、`bytes`、`files`、`total_bytes`、逐文件清单摘要 `inventory_digest`、`src_inventory_digest`（快照内 `src/` 摘要，须等于 `source.inventory_digest`）、包含/排除范围。
- `build`：`command_template`、`target_dir`、`profile=debug|release`、`offline=true`、`locked=true`、起止时间与耗时、`cargo`/`rustc` 版本、每个 crate 的退出码（`all_exit_zero` 必须为 `true`）。
- `artifacts`：`source-inventory.json`、`snapshot-inventory.txt` 的 sha256 与字节数。
- `platform`：`os`、`arch`、`release`、`node`、CPU 数。
- `checks`：`self_check=passed`、`credential_scan`（按名排除数、内容命中数、扫描规则清单）。

### 11.4 失败即停条件

| 条件 | 脚本表现 |
|---|---|
| **构建非零退出** | 任一 crate 的 `cargo build` 退出码非 0 → 立即失败，不写 `manifest.json` |
| **构建期间源码变了** | 构建前后 `src/` 清单摘要不同 → 失败（二进制与快照可能不同源），等源码稳定后重跑 |
| **哈希不符** | 自检重读二进制 / `Cargo.lock` / 快照 / 清单附件，与内存值不一致 → 失败 |
| **缺少快照 / 快照不可解** | `source-snapshot.tar.gz` 不存在、`tar -xzf` 失败，或解包清单与 manifest/`src` 摘要不一致 → 失败 |
| **包内含凭据** | tar 条目命中凭据文件名，或内容命中私钥/令牌特征 → 失败（不写 `self_check=passed`） |
| **verify 任一项 FAIL** | 退出码非 0，包不可用于切流 |

### 11.5 自检与 verify 的边界

- 构建脚本写盘后**重新读回** `manifest.json`、重新计算全部哈希、重新解包快照逐项比对；全部一致才把 `checks.self_check` 写成 `passed` 并最终读回校验。
- `verify-cutover-package.mjs` 独立复核同一组账目：文件在不在、哈希对不对、快照能否解开且清单一致、三份锁是否与 manifest 一致、包内有无凭据；输出人读 PASS/FAIL 与退出码。
- 两者只证明"包与账本一致"，**不证明行为一致**；行为门仍按 §1、§4 与 `docs/rust-cutover-gates.md` 执行。
- 构建脚本支持 `--release`（缺省仍 debug），`manifest.json` 的 `build.profile` 与 `build.command_template` 会同步标注；release 构建的实测与取舍见 **§14**。切流窗口内用哪个 profile 必须显式选定，不得拿 debug 包顶替 release 包。
- `src/` 清单当前为 279 个文件（38,301 行）：除构建目录外，`src/interfaces/web/.git/`（嵌套仓库元数据）也被排除，既不进清单也不进包。
- **二进制不保证逐字节可复现**：2026-12-10 两次独立构建（`source.inventory_digest` 相同）产出的二进制 SHA 不同，故"同一份源码"以 `source.inventory_digest` 为准，二进制 SHA 只作包内一致性核对，不能用于跨构建比对。
- 包内 `scripts/` 含构建与校验脚本本身；凭据内容扫描已对脚本自身源码做过反假阳性处理（特征正则运行时拼接），仍按 0 命中要求。

### 11.6 切流包实跑验证（2026-12-10）

为防止"包能构建但跑不起来"，对 `tmp/cutover-package/bin/` 的二进制做了一次**副本实跑**（不碰正式库/端口）：

```sh
# 1) 一致备份主库与保存会话库到 tmp/pkgrun/，保留 harness.sqlite.conversations/ 目录
# 2) 用切流包二进制 + 待切配置起在随机端口
tmp/cutover-package/bin/teamharness-r5-sealed-api serve-operations \
  --approve-write-root "$PWD/tmp/pkgrun/harness.sqlite" \
  configs/teamharness.cutover.json src/interfaces/web/out 52777 \
  tmp/cutover-package/bin/teamharness-team-runtime-host \
  tmp/cutover-package/bin/teamharness-sqlite-manual-dispatch \
  --pi-node /usr/local/bin/node
```

结果：`{"address":"127.0.0.1:52777"}`、`/` **200**、`/api/v2/conversations` 返回 `default` + 保存会话、`/permission` 三档齐全（`read-only` available、`workspace-write`/`full-access` 因 profile 上限不可用）、`approval_policy:"not_implemented"`、stderr 空；停止后端口释放。

**踩到的坑（切流必查）**：`--approve-write-root` 指向的库必须带同名的 **`<db>.conversations/` 目录**，缺了会直接拒启并只报
`{"error":"sealed_store","message":"No such file or directory (os error 2)"}` —— 这个错误码看不出是"缺目录"，极易被当成库损坏。S3 备份时必须连目录一起拷/建。

## 12. S4/S5 launcher 彩排结果（2026-12-10，副本）

> 状态：**仅彩排，未改正式配置、未起停正式服务**。目的：用切流包二进制在独立 launcher 工作区演练「经 launcher 起停 + 进程认领 + 单实例 + 端口归属 + 回退映射」，为 S4–S6/R5 的 launcher 映射提供实测依据。

### 12.1 环境与边界

- launcher 工作区：`tmp/r6-rehearsal/`，独立 `doc_project_startup/projects.json`，唯一工程 `TeamHarnessRehearsal`；运行记录/日志在 `tmp/r6-rehearsal/doc_project_startup/runtime/`，与正式 launcher 状态不共享。
- 工程根：`path=/Users/ychyang/Documents/TeamHarness`、`cwd="."`；`entries` 用相对工程根的路径（launcher `owned()` 以此认领）。
- 端口：`49321`（起前 `lsof -nP -iTCP:49321 -sTCP:LISTEN` 空闲）。
- 数据库：`tmp/r6-rehearsal/data/harness.sqlite` + 同名 `.conversations/`（4 个保存库）；由正式库逐库 `sqlite3 "file:<源>?mode=ro" ".backup '<副本>'"` 一致复制，5 库 `PRAGMA integrity_check=ok`，复制后无 `-wal/-shm/-journal`。
- 二进制：`tmp/cutover-package/bin/` 的 `teamharness-r5-sealed-api`、`teamharness-team-runtime-host`、`teamharness-sqlite-manual-dispatch`。
- 配置：`configs/teamharness.cutover.json`（`active=baizhi-deepseek-flash`）。
- 边界核对：正式 `doc_project_startup/projects.json` 未改（sha256 `f9908b1d…`，mtime 2026-12-09 15:51）；正式 `8765`（node PID 95771，12:15 启动）与 `59431`（PID 50541，21:44 启动）全程 PID/启动时间未变。
- 命令用绝对路径（与 S5 模板一致）：`--approve-write-root`、CONFIG、WEB_OUT 均须是绝对规范路径（二进制 `canonical()` 会拒绝相对路径）。

### 12.2 启动前硬门

```sh
node src/interfaces/cli/main.mjs maintenance cutover-audit \
  --db "$PWD/tmp/r6-rehearsal/data/harness.sqlite"
```

结果 `ready:true`：5 库 `blockers={}`，`dispatch` 仅 `finished`，`pending/claimed/needs_check=0`，`pendingTools=0`，`wait.total=0`（证据 `01-audit-before.json`）。不满足不得启动。

### 12.3 演练结果

| 步骤 | 命令 | 实测结果 | 判据 |
|---|---|---|---|
| 初始状态 | `LAUNCHER status TeamHarnessRehearsal` | `pids: []`、`ready:false` | 无监听、无 state.json |
| 启动 | `LAUNCHER start TeamHarnessRehearsal --no-open` | PID **55200**；`{"address":"127.0.0.1:49321"}`；`curl /` **200**；`lsof` 仅 1 个监听 | 端口唯一；ppid=1、PGID=55200 |
| 认领 | `LAUNCHER status` | `pids:[55200]`、`ready:true` | ① state.json 记录 PID=监听 PID；② `ps` 启动时间/命令/cwd 与记录一致（`same_process`）；③ 命令 token 命中 `entries` 的包内二进制；④ cwd=`/Users/ychyang/Documents/TeamHarness`；⑤ HTTP 200 |
| 重复 start（不 stop） | 再次 `LAUNCHER start … --no-open` | 返回**同一 PID 55200**，启动时间未变，监听仍 1 个，`status` 仍 `ready:true` | `start` 对健康单实例幂等复用；不重启、不报错、不产生第二实例。桌面按钮走 `restart`，才会先停后启 |
| 停止 | `LAUNCHER stop` | `stopped:[55200]`；PID 与 PGID 55200 全部消失（含 5 个 host 子进程）；端口释放；`status` 回到 `pids:[]` | 按 state 记录核验身份后对进程组 SIGTERM |
| 可重复 | 第二轮 `start` → `stop` | 新 PID **55645**、200、认领成功、stop 全清 | 同一副本可反复起停 |
| 回退映射 | 将 `entries` 改为仅 `["src/interfaces/cli/main.mjs"]` 后跑 `status`/`stop`/`start` | 三者均**拒绝**：`端口 49321 被非本工程进程 PID 55735 占用；未终止它`；进程与监听**仍在** | launcher 不按端口猜杀，安全失败 |
| 恢复双 entries | 改回两条 `entries` 后 `status` → `stop` | 立即认领 PID 55735，`stop` 正常退出、端口释放 | 双条映射可同时认领 Node/Rust 进程 |

### 12.4 三项结论

1. **认领**：launcher 不靠端口猜，靠「state 记录同一进程（启动时间/命令/cwd）+ cwd 在工程根内 + 命令 token 命中 `entries`」；双 entries 下能稳定认领 Rust `serve-operations` 进程，`status` 的 PID 与 `lsof` 监听者一致。
2. **单实例**：`start` 在已有健康单实例时直接复用并返回原 PID（幂等），不会重启也不会起第二份；只有 `restart` 才先停后启。因此「再次双击」走 restart 的语义是停旧再起，不是并行双实例。
3. **回退映射**：`entries` 只留旧 Node 入口时，launcher **不能认领、也拒绝停止**当前 Rust 进程（只报占用、不杀）；恢复双条后立即恢复认领/停止能力。**结论：P9 的双 `entries` 是回退期用映射停机的必要条件；回退配置不能只保留旧入口，更不能按端口猜杀。**

### 12.5 本次踩到的坑（S3/S6 必做）

- 停服后副本库会留 `-wal/-shm`；此时 `cutover-audit` 报 `cutover_sidecar`，再次 `serve-operations` 报 `{"error":"sealed_store","message":"snapshot has SQLite sidecar; refusing immutable open"}`（本次第二轮启动即因此失败一次，见 `service.log` 22:02:18）。
- 处置：逐库 `PRAGMA wal_checkpoint(TRUNCATE)`（5 库均 `0|0|0`）后删除 0 字节侧文件，才能审计/再启动。实测停服后及只读查询后都可能出现 0 字节侧文件，**启动前最后一步必须再 checkpoint 并确认无侧文件**。
- Rust 首次启动在 5 个库各建 `audit_event`、`workspace_prompt_version` 两表（副本表数 20→22），`records` 行数不变；这是切流首笔真实写入，与 S6 注记一致。

### 12.6 未触发模型调用（证据）

- 起前与停后 `cutover-audit --db <副本>` 均 `ready:true`；5 库 `dispatch` 仅 `finished`，`pending/claimed/needs_check=0`、`pendingTools=0`、`wait.total=0`。
- 5 库 `audit_event` 行数均为 **0**；`team_dispatch` 计数与起前一致（default 0、`01e8…` 2、`9cd…` 0、`ba74…` 7、`c8dc…` 24）；主库 `records` 保持 20 行。
- 运行中 `lsof -nP -i -a -p <PID>` 仅有 `127.0.0.1:49321 (LISTEN)`，无出站连接；`service.log` 无 provider/model 错误。

### 12.7 证据位置

- `tmp/r6-rehearsal/evidence/`：`01-audit-before.json`、`02-status-initial.txt`、`03-start.txt`、`04-start-verify.txt`、`05-status-claim.txt`、`06-start-again-single-instance.txt`、`07-stop.txt`、`09-audit-after-stop{,.json,.txt}`、`09a-sidecars-and-checkpoint.txt`、`10-repeat-cycle.txt`、`11-fallback-start.txt`、`12-fallback-entries-change.txt`、`13-fallback-old-entry-only.txt`、`14-fallback-restore-dual-stop.txt`、`15-final-audit.json`、`15-model-call-and-boundary-check.txt`；配置双条副本 `projects.dual.json`。
- 运行日志：`tmp/r6-rehearsal/doc_project_startup/runtime/TeamHarnessRehearsal/service.log`。

## 13. P 前置门一键自查（`scripts/cutover-preflight.mjs`）

> 2026-12-10 新增。把 §1 的 P0–P10 整理成可执行、可复用、可留证的 **P0–P7 只读检查**：一条命令给出 `go / no-go` 与逐项证据。
> 它**只做检查**，不替代 §1 原表、§2 的 S0–S9、§4 观察期与 §8 签收；也**不做 dry-start**，不替代 P8。

### 13.1 用法

```sh
cd /Users/ychyang/Documents/TeamHarness
node scripts/cutover-preflight.mjs \
  --db backend/data/harness.sqlite \
  --package tmp/cutover-package \
  --config configs/teamharness.cutover.json \
  --port 8765
```

可选参数：

| 参数 | 含义 |
|---|---|
| `--json` | stdout 只输出结构化 JSON，供归档；stderr 只有 Node `node:sqlite` 的 ExperimentalWarning |
| `--root <工程根>` | 默认取脚本上一级；副本/沙盒测试用，`--db`/`--package`/`--config` 相对它解析 |
| `--project <工程名>` | 默认按 `--port` 在 `doc_project_startup/projects.json` 中匹配；匹配不到且只有一个工程时按唯一工程处理（WARN） |

退出码：`0 = go:true`，`1 = go:false`（存在 FAIL），`2 = 用法/内部错误`。归档示例：

```sh
node scripts/cutover-preflight.mjs ... --json > tmp/cutover-preflight/$(date +%Y%m%dT%H%M%S).json
```

**只读保证**：数据库一律 `file:...?mode=ro&immutable=1` + `PRAGMA query_only=ON`；不 checkpoint、不建表、不写库、不生成 `-shm`；不删/移/改权限任何文件；不读凭据内容（`auth_tokens.json` 只 stat）；不起停服务、不联网、不调用 git。会执行的只有 `lsof`、`ps`、`lsof -d cwd`、`cargo --version`、`rustc --version`。

### 13.2 输出怎么读

每项一行：`[PASS|FAIL|WARN|SKIP] <gate> <label> — 一句证据`，FAIL 下一行是 `→ 处置：…`。

| 状态 | 含义 | 是否阻断 |
|---|---|---|
| `PASS` | 已核对且符合预期 | 否 |
| `FAIL` | 已核对且不符合；**失败即停** | **是** |
| `WARN` | 已核对但需人工签收/条件性风险（如 `network:false`、包龄 >24h） | 否，但须登记 |
| `SKIP` | 无法核对或不适用（如库不可读、配置不可解析）；原因写在证据里 | 否，但须在切流记录注明 |

总判定：**`go:true` 当且仅当没有 FAIL**；`WARN`/`SKIP` 不阻断。末尾的「失败即停（逐项）」就是 `go:false` 时必须先处理的清单。`go:true` 只表示本脚本的检查全过，不构成切流授权。

### 13.3 检查映射（脚本 gate ↔ runbook 原门）

| 脚本 | 检查内容 | 对应原门 |
|---|---|---|
| **P0** | `--config` 存在/可解析；`active` 存在；active profile 通过 `src/infrastructure/config.mjs` 的 `config()` 字段校验（含 `network` 布尔、`credential_ref` 形式、workspace 存在）；`cargo`/`rustc` 可查且主版本一致 | §1 P0（工具链）、P8（**仅静态校验，非 dry-start**） |
| **P1** | 主库存在、原址普通文件、`nlink=1`、可读；`.conversations/` 为原址目录；catalog 与 `*.sqlite` 一一对应（无 orphan/.building）；逐库 `PRAGMA integrity_check` 与必需表 | §1 P4（主库路径）+ P6（逐库审计） |
| **P2** | 逐库 `team_dispatch` 的 `pending/claimed/needs_check/unrecognized`；`records` 中 session 的 `running/pause_requested/cancel_requested` 与未知状态；`pendingTools`；`ledger_agent_wait` 总数；非零时逐行列出 id/agent/status | §1 P5、P6 |
| **P3** | 每个库旁 `-wal/-shm/-journal`（含无主侧文件） | §1 P7 |
| **P4** | `lsof` 目标端口的监听者；`ps` 的 PID/PPID/PGID/启动时间/命令/cwd；用 `doc_project_startup/runtime/*/state.json` 的 `pid/birth/command/cwd` 判 launcher 认领，并复核 cwd 在工程根内、命令 token 命中 `projects.json` 的 `entries`；给出「旧 Node / Rust / 未知」 | §1 P1/P2/P3 |
| **P5** | `projects.json` 目标工程的 `entries` 是否同时含旧 Node 入口与新 Rust 入口（`teamharness-r5-sealed-api`） | §1 P9 |
| **P6** | 包目录/`manifest.json` 存在；schema、`all_exit_zero`、`offline/locked`、`self_check=passed`、`unchanged_during_build`；三个二进制与快照/清单附件的字节数和 sha256 复核 | §11 |
| **P7** | `~/Documents/Fuhua/auth_tokens.json` 存在且可读（只 stat，不读内容） | 权限闸门（`network:true` 时服务会拒启） |

### 13.4 关键口径（容易踩的四处）

1. **P3 有侧文件时，P1/P2 只是「主文件口径」，不是事实全貌。** `immutable=1` 会忽略 `-wal`；运行中的库若还有未合并 WAL，P1 可能看到“旧登记清单 / 0 表库”，P2 可能看到“已被后续事务覆盖的 claimed/running”。脚本会在证据里标注「主文件口径（-wal/-shm 未合并，可能是假阳性/旧状态）」。**正确顺序：先停旧写者 → `PRAGMA wal_checkpoint(TRUNCATE)`（期望 `0|0|0`）→ 复跑本脚本**；复跑仍非零才按行处置。预检本身不 checkpoint、不删侧文件。
2. **P4 的“认领”复刻 launcher 的判定**：`state.json` 的 `pid` 与监听者一致，且 `birth/command/cwd` 三者与当前进程一致（防 PID 复用）；cwd 在工程根内；命令 token 命中该工程 `entries`。任一项不满足都按“未认领”FAIL，并明确禁止按端口 kill。Rust 进程能被认领的前提正是 P5 的双 `entries`。
3. **P5 只认两类入口**：旧入口是 `.mjs/.cjs/.js`（当前正式旧入口为 `src/interfaces/cli/main.mjs`），新入口必须是 `teamharness-*` 二进制且含 `teamharness-r5-sealed-api`。只含一条、两条都是 Node、或 Rust 入口不是 sealed-api 服务二进制，均 FAIL。entry 文件尚未发布只 WARN（S5 前补文件）。
4. **P2 不能拿前端 `state` 视图代替**：`state` 只显示当前代次的 `pending`（`queued`）与 `needs_check`，`claimed` 和过期代次 `pending` 不可见；本脚本按表直查并列出具体行。`claimed` 行额外标 `claimant_pid` 存活/已退出，便于判断“先停进程”还是“人工核对”。

### 13.5 `go:false` 时怎么做

| 失败项 | 动作 |
|---|---|
| P0 配置/profile | 修 JSON / `active` / 字段；`credential_ref` 只用 `env:NAME` 或百智云专用的 `auth_tokens:baizhi_api_key`，**不打印值**；`network:false` 只 WARN，但按 S6 起 Rust 前须先过 P8 |
| P0 cargo/rustc | 安装/定位工具链，设 `$CARGO`/`$RUSTC`；注意二进制运行时会加载源码树 JS，冻结不只冻二进制 |
| P1 路径/catalog/完整性 | 路径必须是原址普通文件、`nlink=1`；catalog 与文件必须一一对应。**有侧文件时先 checkpoint 再复跑**，当前 orphan/空库结论不得直接用于删文件 |
| P2 队列非零 | 先停写者或按 §3 R4 处置：`pending` 不能靠启动探测（Node serve 会重放），`claimed` 先核 `claimant_pid`，`needs_check` 人工核对不重放，`wait`/`pendingTools` 清零后再切；不得跳过 |
| P3 侧文件 | 停旧写者 → 逐库 checkpoint（`0|0|0`）→ 确认无进程持有 → 只删 0 字节侧文件；脚本只提示，不代删 |
| P4 端口/归属 | 不按端口 kill；先查监听者来源与 launcher 运行态，修 `state.json`/`entries` 后复跑；多监听即停 |
| P5 entries | 保留旧 Node 入口，补 `"tmp/<发布目录>/bin/teamharness-r5-sealed-api"`（路径按实际发布目录）；把包内二进制放到该路径；改完 `python3 -m json.tool` 校验。只留旧入口时 launcher 既不能认领也不能停 Rust（§12.4 彩排结论） |
| P6 切流包 | 在**本次切流窗口内**从同一份源码重跑 `node scripts/build-cutover-package.mjs --out <dir>`，再跑 `node scripts/verify-cutover-package.mjs --out <dir>`；不得复用演练包或旧 SHA |
| P7 auth_tokens | 补齐 `~/Documents/Fuhua/auth_tokens.json`（chmod 600）或把 active 凭据改为 `env:NAME`；只引用名，绝不在日志/文档/截图落明文 |

### 13.6 本次实跑（2026-12-10，只读）

- **正式库直跑**（Node PID 95771 仍存活）：`NO-GO`，FAIL 5 / WARN 1 / PASS 15 / SKIP 1。FAIL 为 P1 catalog、P1 未登记库 01e8、P2 c8dc（2 claimed + 2 running）、P3（10 个侧文件）、P5（entries 只有 Node）。**前四项都是 `immutable=1` 不合并 WAL 的暂态**（证据里已标「主文件口径」）：把主库与 4 个会话库用 SQLite backup API 复制成一致副本后，P1/P2/P3 全 PASS。
- **一致副本复跑**：`NO-GO`，FAIL 1 / WARN 1 / PASS 20；唯一 FAIL 是 **P5 entries 缺 Rust 入口**，另有 `frontend/cli.mjs` 文件不存在的 WARN。
- **沙盒复跑**（副本 + 双 entries + 空端口 8955）：`GO`，FAIL 0 / WARN 0 / PASS 21。
- 结论：**当前真正的切流前置缺口是 P5 双 entries；P3 是运行中的暂态（停旧后必须 checkpoint 并复跑才能定论）。不得据正式库直跑的 P1/P2 行级结果去删 01e8 或处置 c8dc 的 claimed/running。**
- 证据：`tmp/cutover-preflight/{real-run,copy-run,sandbox-run}.{txt,json}`；正式库文件在自查前后 size/mtime 未变（主库 217,088 B @ 2026-12-09 17:35，`-wal`/`-shm` 亦未变）。

### 13.7 本脚本不覆盖的部分

- 不做 dry-start/HTTP 探针，不验 S6 实际启动、S7 只读核对与 §4 观察期；`go:true` 不等于 P8 通过。
- P6 只复核 manifest 与包内文件哈希；源码快照解包逐文件比对仍须另跑 `scripts/verify-cutover-package.mjs`。
- P7 只 stat，不校验 `credential_ref` 引用名是否存在于 `auth_tokens.json`（读内容被明确禁止），由服务启动时判定。
- P4 依赖 `lsof`/`ps` 输出与当前用户权限；读不到 cwd 时按未认领处理（安全失败）。
- 不覆盖 P10 影子差异、构建冻结 SHA、技术门/业务门签收；这些仍按 §1、§6、§9 与 `docs/rust-cutover-gates.md` 执行。

### 13.8 侧文件口径修正（2026-12-10，主控补）

预检脚本原先把"有 `-wal/-shm` 时读到的非零队列/缺表/catalog 差异"直接判 `FAIL`，会对**运行中的库**给出假阻断（`immutable=1` 不合并 WAL，读到的是旧主文件）。已改为：

- 库旁存在侧文件时，`P1 catalog`、`P1 缺表`、`P2 队列` 一律降级为 **WARN**，并在 detail 里标「主文件口径、可能为旧状态」；
- `P3 侧文件` 仍判 **FAIL**（`serve-operations` 启动前确实拒绝侧文件，即使是 0 字节），这是真实前置，不是假阳性；
- 处置顺序不变：**先停写者 → `wal_checkpoint(TRUNCATE)` → 清 0 字节侧文件 → 复跑**，复跑仍非零才按行处置。

实测两种口径：
- 运行中的正式库（写者仍在）：`go:false`，FAIL 只剩 **`P3 侧文件`** 与 **`P5 回退映射`**，其余 PASS/WARN —— 这正是"库还没停"和"entries 还没加 Rust 入口"两个真实前提。
- 一致副本：`go:false`，FAIL 为 `P3 侧文件`（副本里残留 0B 侧文件，启动前必须清）与 `P5 回退映射`。

## 14. release 构建（2026-12-10 实测）

> 状态：**release 构建已跑通并实测**（同一份源码、一致副本、随机高位端口、零模型调用）；**未在正式窗口/正式端口/真实 provider 下实测**。原有 debug 包 `tmp/cutover-package/` **保留作对照，未覆盖**。证据：`tmp/release-verify/`（`copy.log`、`integrity.log`、`audit-before-start.json`、`serve-test.log`、`serve-test2.log`、`audit-after.json`、`pkg-build-release.log`、`pkg-verify-release.log`）。

### 14.1 命令

直构（本次手工实测口径，`CARGO_TARGET_DIR` 不落在包目录里）：

```sh
cd /Users/ychyang/Documents/TeamHarness
for c in r5-sealed-api team-runtime-host sqlite-manual-dispatch; do
  CARGO_TARGET_DIR="$PWD/tmp/release-target" ~/.cargo/bin/cargo build --release --offline --locked \
    --manifest-path "src/prototypes/$c/Cargo.toml"
done
```

- `cargo` 不在 DSH bash 的 PATH 里，必须用绝对路径 `~/.cargo/bin/cargo`（经验 #1176）。
- `--release` 必须紧跟在 `build` 之后；三 crate 各自带 `Cargo.lock`，`--locked` 照旧。

成包（脚本新增 `--release` 开关；**缺省仍是 debug，原默认行为未变**）：

```sh
node scripts/build-cutover-package.mjs --out tmp/cutover-package-release --release
node scripts/verify-cutover-package.mjs --out tmp/cutover-package-release
```

`manifest.json` 的 `build.profile` 写 `debug` 或 `release`，`build.command_template` 同步带/不带 `--release`；`verify` 会检查两者一致（不一致即 FAIL）。

### 14.2 体积与 sha256（debug 包与 release 包同源，`source.inventory_digest=3c8dfd…`）

| 二进制 | debug 字节 | release 字节 | release/debug | sha256（release） |
|---|---|---|---|---|
| `teamharness-r5-sealed-api` | 9,221,640（9.22 MB） | 3,133,664（3.13 MB） | 34.0% | `68cd77f37defe46d741f4c3cfa871d510784a99c7a4ac1ad4c68606424691ff3` |
| `teamharness-team-runtime-host` | 11,852,560（11.85 MB） | 3,745,200（3.75 MB） | 31.6% | `2387093fc5b0180e718a6023c8f66df9b7074a476a6d0afb75f44d40b9b546a8` |
| `teamharness-sqlite-manual-dispatch` | 616,080（0.62 MB） | 460,112（0.46 MB） | 74.7% | `4e4b87af32e06da906fcc6adf78906d94877747d773eb61fe872e39e883e54b5` |
| 合计 | 21,690,280（21.69 MB） | 7,338,976（7.34 MB） | **33.8%** | — |

- 两次独立 release 构建（手工 `tmp/release-target/` 与脚本 `<out>/target/`）产出的三个二进制 **sha256 完全相同**；debug 曾观察到同源不同 SHA（§11.5），release 这一轮没有复现。
- 发行面：release 三件套合计 **7.34 MB**，比 debug 少 **14.35 MB（-66.2%）**。

### 14.3 构建耗时

- cargo：`r5-sealed-api` 9.03 s、`team-runtime-host` 8.76 s、`sqlite-manual-dispatch` 0.26 s；空 target 目录、离线、Apple Silicon，墙钟合计 **18 s**。
- 整包脚本（构建 + 源码快照 + manifest 自检）：`build.duration_ms=16970`（**约 17.0 s**）。

### 14.4 实跑验证（release 二进制 + `configs/teamharness.cutover.json` + 正式库一致副本）

副本：`sqlite3 "file:<源>?mode=ro" ".backup '<副本>'"` 逐库复制主库与 4 个保存库（含 `<db>.conversations/` 目录），5 库 `PRAGMA integrity_check=ok`、无侧文件、`cutover-audit` 起前 **`ready:true`**。端口：51234（首轮）、51777（次轮）。

| 项 | 结果 |
|---|---|
| 启动耗时（spawn → 首个 200） | **1234 ms**（首轮冷启）、**447 ms**（次轮）；debug 同副本 460 ms —— 同量级，release 未见变慢 |
| stderr | **0 字节**（两轮）；stdout 只有 `{"address":"127.0.0.1:<port>"}` |
| `/` | **200**，返回 Next 构建的前端 HTML |
| `/api/v2/conversations` | **200**，`presets` 5 个 + `sessions` 5 个（`default` + 4 个保存会话） |
| `/api/v2/permission` 三档 | **200**：`read-only` available；`workspace-write` `profile_ceiling`（profile 未授予额外工具，等价 read-only）；`full-access` `operator_not_enabled` |
| 三档切换 | `PATCH full-access` → **400** `operator_not_enabled`（闸门生效）；`PATCH workspace-write` → **200**；`PATCH read-only` → **200** |
| `/api/v2/trace` | **200**，6 条事件可读 |
| 停机 | SIGTERM 后正常退出，端口释放，无残留 `team-runtime-host` / `sqlite-manual-dispatch` 子进程 |
| 停后审计 | `cutover-audit` **`ready:true`**，各库 `runs.running=0`、`dispatch.pending/claimed=0`、`pendingTools=0` |
| 零模型调用 | 全程只发 `GET` + `PATCH /api/v2/permission`，未打 `/api/v2/chat`、`/run`；无 provider 请求 |

**踩到的坑（切流必查）**：跑过一次后，副本主库与会话库都会留 `-wal/-shm`，**下一次 `serve-operations` 直接拒启**，只报 `{"error":"sealed_store","message":"snapshot has SQLite sidecar; refusing immutable open"}`。重启前必须逐库 `PRAGMA wal_checkpoint(TRUNCATE)` 并清掉 0 字节侧文件（与 §13.8 的 P3 同一条前置）。

**另一条已知约束（release 不改变）**：二进制在编译期把源码树路径写死（`CARGO_MANIFEST_DIR/../../infrastructure/config.mjs`），运行时仍要加载源码树里的 JS；发布必须随源码树部署，只拷 `bin/` 不够。

### 14.5 切流用哪个 profile：建议 **release**

理由：同一份源码下行为实测一致（HTTP/权限三档/起停/审计全部与 debug 同结论），体积只有 debug 的 33.8%，启动耗时同一量级（447–1234 ms vs debug 460 ms），分发与冷启动都没有 debug 的收益。

**风险（必须写进切流记录）**：

1. **release 未在正式窗口实测**：没有在 8765、真实 provider、真实并发与长时间观察期下跑过；§4 观察期结论不能从本次副本实测外推。
2. **优化语义差异**：release 默认关闭 `debug_assertions` 与整数溢出检查（`overflow-checks=false`），panic 位置与溢出行为可能与 debug 不同；本次没有压测内存/CPU，也没有做过长跑。
3. **回退要留底**：切流窗口内 release 出现任何行为差异，立即回退到 debug 包（同一份源码现成可建），并记录差异；两个包不要混用。

### 14.6 本节未验证

- 正式端口 8765 上的 release 端到端、真实 provider 调用、多用户并发与观察期表现。
- 跨机复跑（不同 macOS / 机型）与「只拷 `bin/` 不带源码树」的部署方式。
- release 下 `--enable-full-access` 放开后的实际执行行为（本次闸门关闭）。
- 内存/CPU 占用与长跑稳定性；release 特有的 panic/溢出路径未覆盖。
