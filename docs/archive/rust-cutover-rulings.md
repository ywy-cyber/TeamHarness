# 历史：Rust 切流裁定项记录

> 历史演练记录。文中的候选配置已退役，当前配置从 `configs/teamharness.example.json` 起步，测试见[实战验收批次](../acceptance-campaign.md)。
>
> 本文件按裁定项分节。**本次只写第一节**；其余裁定项由各自负责人补写，不得在本节内合并。
> 记录日期：2026-12-10。副本演练根目录：`tmp/r7-item1/`（证据：`result2.json`、`audit-before.json`、`service.out`、`service.err`、`drive.py`）。
> 硬边界遵守情况：`configs/teamharness.json` 未改（mtime 仍为 2026-12-09 17:49、SHA-256 `9f4a3dd1…`）；正式 `8765` 未起停（仅 `lsof` 只读确认）；`59431` 未触碰；全程零联网请求（socket 采样无任何连出）；凭据内容未读入交付物（仅 `config.mjs` 运行时解析引用）；未执行 git。

## 一、裁定项①：正式 profile 配置

### 1.1 现状：正式配置让 Rust 直接拒启（已在副本复现）

正式配置 `configs/teamharness.json`（冻结）里有两个 profile：

| profile | network | base_url | credential_ref | 地位 |
|---|---|---|---|---|
| `proposed`（`active` 指向它） | `false` | `https://example.invalid/v1` | `env:HARNESS_API_KEY` | 占位；`runStatus` 恒为 `offline` |
| `baizhi-deepseek-flash` | `true` | `https://ai-api-gateway.app.baizhi.cloud/api/openai/` | `auth_tokens:baizhi_api_key` | 真实可用；`runStatus` 为 `ready` |

也就是说：**正式配置本身已经有可跑的真实 profile，阻断点只是 `active`（以及 A/B/C 预设）指向了离线占位**。

拒启链路（`serve-operations --approve-write-root … --pi-node NODE`）：

1. `src/prototypes/r5-sealed-api/src/main.rs:249-257` → `operations::Approval::with_pi`；
2. `src/prototypes/r5-sealed-api/src/operations.rs:48` → `check_config`；
3. `operations.rs:61-74` 起 node 子进程跑 `src/infrastructure/config.mjs` 的 `loadProfiles` + `runStatus`；其中 `operations.rs:65`（内联 JS）写死 `if (runStatus(profiles[active], false) !== 'ready') process.exit(2);`；
4. `config.mjs:43-48` 的 `runStatus`：`network:false` → 一律 `offline`；`network:true` 时凭据可解析才是 `ready`，否则 `missing_credential`；
5. `operations.rs:76` 把子进程失败映射成对外错误：`operator-approved Pi config must be valid and its active profile ready`。

副本实测（正式配置原样）：

```sh
cd <副本> && …/teamharness-r5-sealed-api serve-operations --approve-write-root "$PWD/harness.sqlite" \
  configs/teamharness.json src/interfaces/web/out 49887 \
  …/teamharness-team-runtime-host …/teamharness-sqlite-manual-dispatch --pi-node /usr/local/bin/node
# [exit 1] {"error":"sealed_store","message":"operator-approved Pi config must be valid and its active profile ready"}
# 且 49887 无 LISTEN：拒启发生在 bind 之前，失败即停。
```

同一份二进制、同一个副本库，只把配置换成候选 `configs/teamharness.cutover.json` 就能起（见 1.4）——阻断的是**配置指向**，不是二进制、库或端口。

同一处还有三个附加前置，切流时须一并满足：

- 端口必须显式非零回环端口（`operations.rs:44-45`），不能传 `0`；
- 所有 profile 必须共享同一个 workspace 根（`operations.rs:66-67`；冲突时子进程 `exit 4` → `operations.rs:75`），根必须是绝对规范目录（`operations.rs:86-97`）；
- `agent_presets` 的每个值必须是已存在的 profile（`config.mjs:111-116`）；profile 字段名走白名单（`config.mjs:16-18`、`:53`），写错字段名直接 `config` 错误。

### 1.2 候选：`configs/teamharness.cutover.json`

做法：**从正式配置逐字节派生**，只动 5 处（其余字段与正式配置完全一致，不做任何"顺手优化"）。

| # | 改动 | 正式值 | 候选值 | 理由 |
|---|---|---|---|---|
| 1 | `active` | `"proposed"` | `"baizhi-deepseek-flash"` | 唯一直接解阻断的改动：`runStatus(active)` 由 `offline` 变 `ready`，满足 `operations.rs:65` |
| 2 | `agent_presets.A` | `"proposed"` | `"baizhi-deepseek-flash"` | 切流后 A 必须能真正跑模型；指向离线 profile 时成员工具投影会退化成 `offline` 空工具（`runtime.rs:128` 要求 `settings.network && role.network`） |
| 3 | `agent_presets.B` | 同上 | 同上 | 同上 |
| 4 | `agent_presets.C` | 同上 | 同上 | 同上 |
| 5 | 顶层新增 `harness_system_prompt` | 无 | `{source:"harness", version:1, prompt:<353 字符>}` | 新能力；切流后应由候选 worker 打底（`provider-settings.mjs:10-12` → `harness-system-prompt.mjs:63-70`）。顶层对象、只读；任何 profile/项目层带这个字段会被显式拒绝（`harness-system-prompt.mjs:26-31`） |

`agent_presets.DeepSeek-A` / `DeepSeek-B` 原本就指向 `baizhi-deepseek-flash`，未改。

**其余字段为什么"不改"（逐项）**——注意切流后真正生效的是 `baizhi-deepseek-flash` 这一组值，它们是正式配置里已有的真实 profile 值，本候选一个字节都没动：

| 字段 | `proposed`（不再生效） | 候选生效值 | 说明 |
|---|---|---|---|
| `provider_id` | `proposed-endpoint` | `baizhi` | 跟随 active profile，不改 |
| `base_url` | `https://example.invalid/v1` | 百智云网关 | 跟随 active profile，不改 |
| `api` | `openai-chat-completions` | 同 | 协议白名单唯一允许值（`config.mjs:60`） |
| `model` | `proposed-model` | `deepseek-flash` | 跟随 active profile，不改 |
| `credential_ref` | `env:HARNESS_API_KEY` | `auth_tokens:baizhi_api_key` | 两者都是引用形式；不改 |
| `system_prompt` | 60 字符占位 | 81 字符原值 | 不改；与 harness 层拼装后总长 508 字符 |
| `workspace` | `.` | `.` | 不改。相对路径在启动 cwd 下解析（`config.mjs:83`），副本演练中把 cwd 设为副本目录，因此 workspace=副本目录，满足"单一 workspace 根" |
| `timeout_ms` | 10000 | 120000 | 不改（正式 config 的真实 profile 已是 120000；10s 会让真实模型普遍超时，但那是占位 profile 的值，切流后不生效） |
| `max_output` | 1024 | 2048 | 不改 |
| `length_retry_max_output` | 无 | 4096 | 不改（`config.mjs:72-75` 只做上限校验） |
| `max_turns` | 8 | 12 | 不改 |
| `max_context_chars` | 60000 | 60000 | 不改（两者同值） |
| `retries` | 5 | 5 | 允许 0–5 次供应商连接重试，工具本身不重放 |
| `network` | false | true | 不改 profile；**开启 network 是通过 active 指向真实 profile 实现的**——见 1.5 的风险 |
| `tools` | `[]` | 10 个团队工具 | 不改（正式 profile 原值） |

未采纳的两条路：

- **新增一个独立 `cutover` profile**：多一份要长期维护的同义 profile，且后续改模型/工具要改两处；`profiles` 名字若与正式不一致，保存会话/预设按名字解析会漂（`config.mjs:98`、`provider-settings.mjs` 均按名查表）。收益为零、回归面更大。
- **直接改正式配置的 `active`**：被硬边界禁止（正式配置冻结）。

### 1.3 候选的自检（静态，未起服务）

```sh
node --input-type=module --eval "
import {loadProfiles, runStatus} from './src/infrastructure/config.mjs';
const b = loadProfiles('configs/teamharness.cutover.json');
console.log(b.active, runStatus(b.profiles[b.active], false), b.presets,
  [...new Set(Object.values(b.profiles).map(v => v.workspace))]);"
# → baizhi-deepseek-flash ready {DeepSeek-A/B, A/B/C → baizhi-deepseek-flash} ["/…/TeamHarness"]
```

`harness_system_prompt` 的组装也做了静态验证（**不调用模型**）：`candidateProvider()` 返回 `network:true`、`model:deepseek-flash`、`tools:10`，`system_prompt` 508 字符且同时含 `【Harness 系统约定…】` 与 `【Agent 个人提示词…】` 两个分段头（harness 353 + 个人 81 + 头）。

### 1.4 实测：副本库 + 随机高位端口，能起、能读、能停干净

准备（只读打开正式库做一致备份，**不写正式库**）：

```sh
out=tmp/r7-item1/replica
sqlite3 "file:backend/data/harness.sqlite?mode=ro" ".backup '$out/harness.sqlite'"
for src in backend/data/harness.sqlite.conversations/*.sqlite; do
  sqlite3 "file:$src?mode=ro" ".backup '$out/harness.sqlite.conversations/$(basename "$src")'"; done
# 逐库核对：无 -wal/-shm/-journal，nlink=1
```

启动（cwd 设为副本目录，使配置里 `workspace:"."` 落到副本）：

```sh
R=$PWD; B=tmp/p8-cutover/build-final/debug
env PI_MODULES_ROOT=…/@earendil-works TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF=1 \
  $B/teamharness-r5-sealed-api serve-operations --approve-write-root "$R/tmp/r7-item1/replica/harness.sqlite" \
  "$R/configs/teamharness.cutover.json" "$R/src/interfaces/web/out" 49562 \
  "$B/teamharness-team-runtime-host" "$B/teamharness-sqlite-manual-dispatch" --pi-node /usr/local/bin/node
```

结果（`tmp/r7-item1/result2.json`，另有一次同样成功的第一轮在 `55163`）：

| 验项 | 结果 |
|---|---|
| ① 能起（不因配置拒启） | stdout `{"address":"127.0.0.1:49562"}`，`service.err` 0 字节，进程树 6（Rust 1 + 5 个会话 host） |
| ② `GET /api/v2/state` | 200；键含 `run_status/can_run/tasks/events/messages/stream/queue…`；`running:[]`、`queued:[]`、`dispatch_needs_check:[]` |
| ③ `GET /api/v2/conversations/<id>/permission` | 200；`available_modes` 三档齐全：`read-only`(available=true)、`workspace-write`(false, `profile_ceiling`)、`full-access`(false, `operator_not_enabled`)；`mode=workspace-write`、`stored_mode=workspace-write`；default 与保存会话 `01e8bd2f…` 两处一致 |
| 附带 | `GET /api/v2/conversations` 200，5 个预设 `run_status` 全 `ready`；保存会话 `/state` 200 |
| ④ 停干净 | stdin EOF → exit 0；无残留子进程；`lsof -iTCP:49562 -sTCP:LISTEN` 空；端口可重新 bind/listen（`port_rebid:true`） |

**零模型调用的证据**（本任务硬要求）：

1. **起前逐库核对**（与 `operations.rs:163-185` `check_queue` 同口径 SQL）：5 个库 `pending/claimed/needs_check = 0`，非终结 run、`pendingTools`、`ledger_agent_wait`、非终态 task 全 0；官方 `maintenance cutover-audit` 输出 `ready:true`（`tmp/r7-item1/audit-before.json`）。带 pending 的库根本起不来（`runtime.rs:111` 是硬门）。
2. **全生命周期 socket 采样**：每 0.15s 扫一次整个进程树（最大 6 进程），8 个采样点内除 `127.0.0.1:49562 (LISTEN)` 外**没有任何 TCP 连接**——没有连出 `ai-api-gateway.app.baizhi.cloud:443`。
3. **只发 GET**：全程只请求 `/api/v2/state`、`/api/v2/permission`、`/api/v2/conversations*`；没有 `POST /chat`、没有 `POST /run`（模型调用只能由这两条或派发行触发）。
4. **起前后库不变**：逐库 `team_dispatch` 总数（0/2/0/7/24）与非终结数（全 0）、`ledger_message` 条数（11/1/1/50/41）完全一致。
5. **反向对照**：拿到正式配置时 `check_queue` 之前的配置门先 `exit 1`；拿到候选配置时队列门通过 → 说明"没有可恢复的派发"是被服务自己核过的，不是我口头保证。

构建与配置的身份（便于复核/复现）：

```
ff4432a6…  tmp/p8-cutover/build-final/debug/teamharness-r5-sealed-api
4ef65e03…  …/teamharness-team-runtime-host
2f089cc1…  …/teamharness-sqlite-manual-dispatch
b6558269…  src/infrastructure/config.mjs
530be6c9…  configs/teamharness.cutover.json
```

### 1.5 开启 network 的真实含义与风险

- **开了就是真调用、真计费**：`network:true` + `--pi-node` 时，`POST /api/v2/chat`（默认 `run:true`）与 `POST /api/v2/run` 都会打到百智云。只有**不带** `--pi-node` 的运维模式才拒绝 Agent 执行（`runtime.rs:857`）。切流后不再有任何"离线保险"。
- **启动前置从"配置在位"变成"凭据可解析"**：`runStatus` 在 `network:true` 时解析 `auth_tokens:baizhi_api_key`（`config.mjs:35-36` 读 `~/Documents/Fuhua/auth_tokens.json`）。该文件缺失/改名/键名不对 → `missing_credential`，服务**直接拒启**（fail-closed，方向正确，但把家目录文件变成了启动热路径依赖）。切流窗口内必须保证它在位；回退时要先确认再动。
- **成本上限第一次真正生效**：`timeout_ms 120000 × max_turns 12`、`max_output 2048`（超长重试 4096），单轮最坏成本由这几个值封顶。切流前应确认老板认可这组预算。
- **错误面**：Rust 不返回 5xx（非 404/410 统一落 400），观察期不能用 5xx 当健康指标；要看 400 的 `error` 码分布（`network` / `missing_key` / `credential` / `runtime_rejected` / `not_found`）与进程存活。
- **建议观察口径**：
  1. 先灰度：只开一个会话、单 Agent（A），跑 1 轮 `chat` 确认 wire 上 system 消息带 harness 分段，再放 B/C 与保存会话；
  2. 每轮记录 `team_dispatch` 的 pending/claimed 峰值与滞留时长、run 的 ended/error 比、provider 失败码；
  3. 以 `cutover-audit`（`ready:true`、非终结派发 0）作为"可否停机/回退"的硬判据，不看端口；
  4. 切流窗口内监控 `auth_tokens.json` 是否存在、`configs/teamharness.cutover.json` 是否被改动（`530be6c9…`），任一变化立刻停。

### 1.6 未做 / 未验证

- **没有**在正式库或正式端口上启动（硬边界）；`8765` 仅在测试前后用 `lsof` 只读确认仍在跑（未被本站起停），`59431` 只读确认未变化。
- **没有**发出任何 `chat`/`run`，因此"真实模型调用成功、harness 提示词在线上 wire 生效"**未验证**——本项只证明"能起且不误调"。
- 本次用的是 `tmp/p8-cutover/build-final/debug/` 二进制（20:13–20:14 构建）；`src/…/state.rs` 20:21 的改动不在其中。配置闸门代码 `operations.rs`(19:10)、`config.mjs`(16:22) 均早于该构建，故**配置判定结论对当前源码成立**；但 P0 要求切流构建从同一份源码重做，不能拿这份二进制当切流包。
- 副本准备的坑（本次踩到一次，切流前务必照做）：保存会话库只要有 `-wal/-shm` 就拒启——`writer_fixture` 对保存会话走的是 `Database::open_snapshot` 直连（`runtime.rs:107`），没有 `startup_reader` 的回落，报 `sealed_store: snapshot has SQLite sidecar; refusing immutable open`。必须 checkpoint(TRUNCATE) 后删侧文件；并且**不要用普通只读连接去预检 WAL 模式的副本库**（会自己造出 `-shm`），预检一律 `?mode=ro&immutable=1`。

## 二、裁定项②：Rust 首启会在每库建两张新表（影子因此非零写）

### 2.1 事实

Rust 宿主第一次接触某个库时，会执行 `CREATE TABLE IF NOT EXISTS` 建两张表：

| 表 | 用途 | 写入时机 |
|---|---|---|
| `audit_event` | 每次 `write`/`edit`/`exec` 与切档尝试的允许/拒绝记录 | 工具执行时（含拒绝） |
| `workspace_prompt_version` | workspace 提示词的 append-only 版本（含回滚与 `self_review`） | 提示词工具成功时 |

这使"影子核对是完全只读、零写"这个说法**不成立**：光起一次 Rust 读服务，副本库里就会多出这两张表（空表时也建）。

### 2.2 为什么不构成回退风险

- 只新增表，**不修改任何既有表的结构与数据**；Node 不认这两张表，读到它们也不会用（现有读路径按表名取数）。
- 回退演练已实测：Rust 写过的副本由 Node 原址复开，任务/事项/消息/stream 计数与历史摘要一致，重放幂等，续写正常（见 `tmp/p8-cutover/evidence/`）。
- 因此 Node 回退后，这两张表会作为"孤儿表"留在库里，**不丢、不冲突、可后续再启 Rust 时继续用**。

### 2.3 需要签收的两点

1. **影子不是零写**：验收影子核对时，允许副本出现这两张表；不要把"库文件哈希变了"当成一致性失败。
2. **审计历史随库走**：切流前的 Rust 审计空表、切流后逐步累积；回退到 Node 期间审计停止增长但内容保留，再切回可续。

### 2.4 建议

接受。若坚持"回退时库必须一字节不差"，则回退必须先删这两张表——但那会连审计一起丢，我认为不值得，且与"未知副作用要留痕"的既有纪律冲突。

## 三、裁定项③：`src/application/agent.mjs` 解冻

### 3.1 发生了什么

该文件属于冻结口径内的现役 Node 应用，但在修"工具拒绝被当成致命错误"时被修改了**两次**：

| 序 | sha256 | 字节 | 改动内容 |
|---|---|---|---|
| 基线 | `6492fa7c…` | 10949 | 冻结时的原文 |
| 第 1 次 | `283bc54b…` | 11266 | 前置/授权类工具拒绝标 `recoverable`；`runAgent` 先判 `terminalTool`，显式 `stop_working` 后不再误判 error |
| 第 2 次 | `dd8251d7…` | 11740 | `advisory` 类拒绝不进 `pendingRepairs`/`unresolved`，普通 final 可正常 `ended` |

### 3.2 已做的验证

- 两次改完各跑一次全量验收，均 **146/146 通过、退出码 0**（`tmp/accept-TCqz9X`、`tmp/accept-dHr9nQ`）。
- 覆盖到的相关组包括：派发、硬停止、取消、命令幂等、脱敏、持久化派发恢复——即 `runAgent` 收敛路径的直接相关面。
- 端到端：修复前"工具被拒 → 整轮 error → 派发 `needs_check`"可复现；修复后真实模型上 A/B 均能继续干活并正常 `finished`、`needs_check=[]`。

### 3.3 代价与不可逆

- **原内容不可恢复**：该工程无 git，冻结基线只存 `sha256/mtime/size`，没有内容副本。回滚已无对象。
- 因此本项只能二选一：**保留当前内容并补记基线**，或承认"冻结已失效"重新冻结整个目录。我建议前者：把新 sha 写进基线文档，并把"冻结 = 内容副本 + 哈希"作为后续纪律（教训入库 #1182）。

### 3.4 建议

保留，并：① 在 `docs/rust-baseline.md` 登记这次解冻与三个 sha；② 后续任何冻结目录的编辑必须先 `tar` 备份内容，再改，再重新记基线；③ 该文件的后续改动同样要跑全量验收。

## 四、切流状态总表（交给老板签字用）

> 复核时间：2026-12-10 21:1x。冻结构建：`tmp/p8f/target/debug`（20:54，源码清单 `eb6f13…`）。证据根：`tmp/p8f/evidence/`、`tmp/p8-cutover/evidence/`。

| 门 | 状态 | 依据 |
|---|---|---|
| 回退可用（Rust 写过的库 Node 能原址复开） | **成立** | Rust 写 `T-0003/E-0003`+2 消息 → Node 8 请求全 exit 0，计数与历史一致，同 `request_id` 重放 `replayed:true` 不增行，Node 续写正常；反向 Node 写→Rust 读逐字段一致 |
| 影子零未登记 | **成立** | 33 路由 / 28 DIFF / 5 exact / **未登记 0**（23 条既有登记或非语义 + 5 条本次登记 D-06–D-10）；`/state` default 11/11、saved 50/50 |
| 配置可启动 | **不成立（等裁定）** | 正式配置 `active=proposed`+`network:false` → `serve-operations --pi-node` exit 1；候选 `configs/teamharness.cutover.json` 在副本上实测能起、零模型调用、三档齐全 |
| 队列闸门 | 成立 | 正式库只读核对：`dispatch_nonterminal=0`、`sessions_bad=0`、`agent_wait=0`、`agent_state_nonidle=0`、`tasks_nonterminal=0` |

### 4.1 回退步骤必须加的前置（已实测，不能跳过）

Node `serve` **会重放 `pending` 派发并真的发起模型请求**（实测：副本里造 `pending` 一条，Node 起后它转 `finished` 并产生 1 次 provider 调用；`claimed(dead)` 转 `needs_check` 不重放；`needs_check` 原样保留）。因此回退前必须：

1. 用 SQL（**不能只看 CLI `state`，它不显示 `claimed`**）查全部非终态派发与当前代次；
2. 对 `pending` 且属于当前代次的逐条登记后 `discarded`（先备份、报批）；
3. `claimed` 先确认进程已停；`needs_check` 人工核对；三类都不得自动重放；
4. 用 `node src/interfaces/cli/main.mjs maintenance cutover-audit --db …` 确认 `ready:true` 后再起 Node。

### 4.2 切流包必须是"二进制 + 源码快照"

冻结构建只冻了三个二进制，但它们在运行时仍从源码树加载 JS worker（`src/prototypes/team-runtime-host/*.mjs`）。**只冻二进制 ≠ 冻行为**：源码一改，同一份二进制行为就变。切流包必须包含源码快照（tar + sha256），并把快照哈希写进 runbook 的签收表。

### 4.3 仍需老板裁定的三条

1. 把正式配置的 `active`（及 `A/B/C` 预设）指向 `baizhi-deepseek-flash`，或改用 `configs/teamharness.cutover.json` —— 二者都会让正式服务开始真实调用模型与计费。
2. 签收"Rust 首启在每库建 `audit_event`/`workspace_prompt_version` 两张表"（第二节）。
3. 签收 `src/application/agent.mjs` 的两次解冻（第三节）。

### 4.4 已知未验

真实 provider 端到端（切流窗口内才验）、`claimed` 且 PID 存活、`pending` 代次小于当前、保存会话库里的非终态派发、正式 launcher 回退链路、浏览器 UI 验收、release 构建、`runtime_trace` 写入迁移。

## 五、执行记录（2026-12-11，老板批准后）

| 项 | 结果 |
|---|---|
| 批准 | 老板回「批准」，三项裁定一并通过 |
| 切流包 | `tmp/r6-release` 本窗口重建，verify **37/37**，profile=debug（与彩排同型） |
| 一致备份 | `tmp/r6-release/backup/`，主库 + 4 会话库，逐库 `integrity_check=ok` |
| 停旧 | `launcher stop` → PID 95771 退出、端口释放、`status` 无 pids |
| checkpoint | 5 库 `PRAGMA wal_checkpoint(TRUNCATE)` 全 `0\|0\|0`，无残留侧文件、无进程占用 |
| 停机审计 | `cutover-audit` **ready:true**，pending/claimed/needs_check/unrecognized 全 0 |
| 映射 | `command` 换 Rust `serve-operations`；`entries` 保留新旧两条；旧配置存 `tmp/r6-release/projects.json.before` |
| 启动 | `launcher start` → PID **64270**，`/` 200，`ready:true` |
| 数据 | `default` + 4 个保存会话可读；Node 时代的历史 trace（6 条）可读；Rust 首启在 5 库建出 `audit_event`/`workspace_prompt_version` |
| 契约 | `/api/tasks` → **410**；`/permission` 三档真枚举，`approval_policy:"not_implemented"` |
| 真实模型冒烟 | A/B/C 全部回复、`needs_check=[]`、trace 28 条、审计空（未用写工具）、日志无错误 |
| 浏览器 | 新界面正常、历史任务上下文（C 引用 T-0001/T-0002、E-0001/E-0002）在 |
| 切流后 preflight | PASS 20 / FAIL 1（仅 `P3 侧文件`，因服务在运行持有 WAL，属预期）/ WARN 0 |

**仍在观察期**（90 分钟）：判据为 `cutover-audit ready`、无非终结派发、日志无 `sealed_store`/`sidecar path mismatch`/`operator-approved Pi config` 类错误。
