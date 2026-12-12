# Agent Team Harness

本机多 Agent 协作 Harness。当前体系为 V1–V9：一个聊天框是唯一用户入口，右侧工作交互流只读展示任务、事项、点对点消息和成员状态；用户用原语建任务、结任务、挂事项、增删 Agent。复用本机 Pi agent-core 1.7.0，不默认联网，不读取真实凭据。

详细接口见 [docs/API.md](docs/API.md)，验收见 [docs/acceptance.md](docs/acceptance.md)，操作步骤见 [docs/workflow.md](docs/workflow.md)。正式服务使用 `var/data/harness.sqlite` 及其逐会话数据库（可用 `--db` 覆盖）。一次性报告在 `tmp/`。

## 用户入口

源码中的工作台支持本地 `/permissions` 和 `/help permissions`，用于当前会话的权限档位（不是成员设置），不发聊天消息；成员增删走 `/add_agent`、`/remove_agent`。可选工具不超出预设；新目录工具 `list_directory`、`disk_usage` 不可用。该入口已离线复验，正式 `8765` 未重启。

在仓库根目录执行。前端依赖通过锁文件安装，模型配置从 `configs/teamharness.example.json` 起步。部署时将本地配置保存在 `configs/teamharness.json`。Pi 依赖的版本和加载方式见下方运行要求。

```sh
pnpm --dir src/interfaces/web install --frozen-lockfile
pnpm --dir src/interfaces/web build
node src/interfaces/cli/main.mjs help
node src/interfaces/cli/main.mjs config --file configs/teamharness.example.json
node src/interfaces/cli/main.mjs accept --stage all
node src/interfaces/cli/main.mjs accept --stage V9
node src/interfaces/cli/main.mjs api --path /api/v2/state --db tmp/cli-example.sqlite
```

前端地址：`http://127.0.0.1:8765/`。启动配置与运行态都在工程内 `doc_project_startup/`，起停只经 `project-launcher --workspace ~/Documents/TeamHarness` 或唯一桌面按钮 `~/Desktop/start_projects/TeamHarness.command`；单实例、重复双击重启已实测。

### 目录迁移状态

正式启动已切至 `src/interfaces/cli/main.mjs` 和 `configs/teamharness.json`。切换时，旧 PID `82430` 的首页返回 `404`。经启动器停启后，新 PID `95371` 独占 `8765`，首页与状态接口均返回 `200`。通过 Chrome 只读核对默认会话和已保存会话历史。

- 旧 `frontend/`、`protocol/`、`backend/application/`、`backend/infrastructure/` 和 `backend/tests/` 已作为空壳目录删除；`src/interfaces/legacy-web/` 也已删除（现役静态根是 `src/interfaces/web/out`，它本就不在服务面）。`backend/data/` 仍包含主库、WAL、SHM 和 `.conversations/`。`var/data/` 是新 CLI 的默认路径，核对时尚未创建。
- 前端构建产物 `src/interfaces/web/out/index.html` 已存在，`.next/`、`node_modules/` 及嵌套前端 Git 仓也随目录迁至 `src/interfaces/web/`。
- 启动器按进程命令与工作目录核对 `entries`，旧启动文件是否还在磁盘上不影响本次认领。用实际 PID 和正式实现验证过，旧入口及双入口配置均能认领，只列新入口则不能。
- 默认会话和三个已保存会话的运行、排队均为零。停机后复查四个 SQLite 库，启动后再查无待派发、已认领或待核对记录。主库文件及路径原地保留，四个会话的消息数量在切换前后相同。
- 启动映射暂留旧、新两条 `entries`。旧 CLI、配置和页面产物已迁走，故障恢复使用新运行包。

### 正式启动切换

1. 在获准的维护窗口暂停通过桌面按钮或 CLI 发起的其他起停，并暂停聊天写入。确认广播源码与离线测试已交接、新 CLI 及 `src/interfaces/web/out/index.html` 已验证。检查各会话状态接口的 `running` 和 `queued`，以只读 SQLite 检查主库及已登记逐会话数据库的 `team_dispatch`。新服务启动会恢复派发，残留待派发项可能触发模型。
2. 在工程根的 `doc_project_startup/projects.json` 中将 `entries` 暂设为 `["frontend/cli.mjs", "src/interfaces/cli/main.mjs"]`。仅替换 `command` 中的入口为 `src/interfaces/cli/main.mjs`、`--file` 值为 `configs/teamharness.json`。保留 `--db var/data/harness.sqlite`、工程根工作目录、端口与现有环境参数。
3. 先用 `project-launcher` 的 `status TeamHarness` 确认仍认领原 PID。复查会话均空闲后执行 `stop TeamHarness`，确认端口已释放，并再次以只读方式检查持久队列。通过后执行 `start TeamHarness --no-open`。完整命令前缀为 `python3 ~/Documents/skills/skills/project-launcher/launcher.py --workspace ~/Documents/TeamHarness`。
4. 确认旧 PID 已退出，`8765` 只有一个新 PID，启动器报 `ready: true`。用只读 GET 检查首页和 `/api/v2/state`，在页面查看已有会话与历史。旧入口暂留在 `entries`，后续可在单独的配置清理中移除。
5. 本次故障恢复使用已测试的新运行包。保留双入口以核对进程归属，通过启动器修正启动参数或重建前端产物后重试。完整旧运行包缺失，旧映射仅供核对。数据库迁移另行安排。

## 团队会话

顶部下拉框切换会话，旁边的 `+` 新建。填写名称并选择一名或多名 Agent 预设后，即可进入一段空白对话。默认会话保留原历史。每个会话独立保存聊天、任务、事项、点对点消息、成员、检索索引和执行状态。刷新页面会重新打开 URL 指定的会话。

成员只能来自 Agent 版本库：先点右上「Agents 管理」创建 Agent（id + 基座 profile + personal prompt），再点顶部 `+` 从库里选成员建会话；直接用库外名字会被拒绝。`configs/teamharness.json` 的 `agent_presets` 不再是成员来源（仅旧夹具/兼容用）。

百智云预设由服务端读取 `~/Documents/Fuhua/auth_tokens.json` 的 `baizhi_api_key`。凭据缺失时，发送仍然保存聊天记录，运行状态返回 `missing_credential`。`configs/teamharness.example.json` 用于离线示例。

构建工作台用 `pnpm --dir src/interfaces/web build`，会话专项回归用 `node src/interfaces/cli/main.mjs accept --stage conversations`。

## 原语

聊天框输入以 `/` 开头即由 Harness 解析，不交给模型自由发挥。普通聊天广播给当前会话全员：空闲成员立即处理，忙碌成员不中断。

| 原语 | 作用 |
|---|---|
| `/new_task 标题 \| 目标 \| 验收 @A @B` | 用户授权建任务；目标分配到指定 Agent |
| `/new_task 目标描述 @A @B` | 未写分段时，首行自动作标题，整段作目标，验收用默认标准 |
| `/satisfy_task T-0001 结项证据` | 用户确认任务结项；证据必填 |
| `/event 事项标题 \| 说明 @A @B [--task T-0001]` | 建事项；可挂任务，也可独立存在 |
| `/add_agent @C` | 把 Agent 加入当前会话 |
| `/remove_agent @C` | 把 Agent 移出当前会话；不能移除最后一名 |
| `/list_agent` | 查看当前会话成员名单 |
| `/stop` | 停止当前会话的执行，清空待派发工作 |
| `/help` | 查看所有命令的语法、示例和执行规则 |

规则：

- Agent 增删属于会话层，优先于任务；当前成员由 `ledger_roster` 动态读取，不再使用构造期固定名单。
- `/help` 与 `/list_agent` 在当前会话回显系统消息，不打断 Agent 或调用模型。
- `@提及`只从命令结尾的连续段解析；正文中的 `@` 不会被误当成员。无 `@` 时 `new_task`/`event` 默认全员。
- 任务只能由用户原语创建和结项；Agent 的 `new_task`/`satisfy_task` 工具仍必须消费用户授权。
- 事项与任务解耦：事项可挂任务或独立存在，事项结项不改变任务状态；任务结项也不要求事项先结项。
- 任务分配是 `owner = 首个 @成员`，`participants = 全部 @成员`。未知成员明确报错，不静默忽略。
- 聊天中用 `@Agent` 强制打断点名成员，用 `@all` 打断当前会话全员。未点名的忙碌成员在下一次模型请求收到消息。

## 交互与工具

聊天在一个事务内记录完整成员快照、提交用户消息和逐成员派发。回执在提交后返回。空闲成员并行开跑；忙碌成员若本轮未读到消息，结束后再处理。

正式回复全文留在用户聊天和 Agent 运行记录里。队友的共享上下文只接收显式 `broadcast_to_team` 广播，发送者不预装自己的广播。忙碌成员在下一次已有的模型轮载入，等待和空闲成员等用户或直接工作唤醒。点对点正文只进入目标 Agent 的收件箱。

| 工具 | 用途 |
|---|---|
| `new_task` / `satisfy_task` | 消费用户授权建任务/结任务 |
| `team_task` / `team_event` | 查询与更新任务、事项、计划 |
| `send_message_to_team_member` | 向一个或多个队友发点对点消息，可挂任务/事项 |
| `reply_message` | 回复点对点消息，回到原发送者 |
| `broadcast_to_team` | 显式向其余当前成员共享一条信息，无唤醒操作 |
| `handoff` | 把控制权交还用户 |
| `satisfy_item` / `review_item` | 申请事项结项、由另一 Agent 核查裁决 |
| `stop_working` | 结束当前运行并进入等待，无需文字回复 |
| `view` | 按倒排索引检索任务、事项、聊天；可用 `include_session` 附加指定 Agent 会话 |

角色对等：Agent 之间可自由反驳、辩论，没有固定高低位；审查结论必须带证据。`satisfy_item` 禁止自审，核查者必须是另一成员。

会话模式的工具来自成员所绑定 Agent 的 profile；`tools_not_granted` 闸门只在非会话（团队 API）路径生效，现役会话不走它。`broadcast_to_team` 单独授权。`view` 返回流摘要与引用 ID，事项和任务正文用 `team_task get`、`team_event get` 读取。`satisfy_item` 会唤醒核查者，`review_item` 会唤醒申请人。`status` 只用于列表过滤，状态只能由结项或核查流程改变。

## API

所有页面与 CLI 走同一 `Application`：

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v2/state` | 当前成员、任务、事项、消息、流、Agent 状态 |
| `POST /api/v2/chat` | 普通消息或原语；原语不接受 `grant`/`targets` |
| `POST /api/v2/stop` | 用户硬停止 |
| `POST /api/v2/view` | 倒排检索，可带 `include_session` |
| `GET /api/v2/roster` | 当前会话成员 |
| `GET /api/v2/tasks`、`/events`、`/messages` | 只读列表 |
| `POST /api/v2/tasks`、`/events` | 受信本机用户兼容入口；网页不再使用 |

消息结构：点对点工具接收 `targets`、可选 `task_id`/`event_id`、结构化 `points` 与自由 `text`；回复通过 `reply_message`，不另造自由协议。群聊广播由 Harness 统一调度，底层仍是预装消息、硬停止与正式回复解码。

## 数据层

SQLite 表：`ledger_task`、`ledger_event`、`ledger_message`、`ledger_review`、`ledger_grant`、`ledger_agent_state`、`ledger_roster`、`stream`，以及 FTS5 trigram 索引 `ledger_search`。中文检索 ≥3 字走 `MATCH` + `bm25`，2 字降级为 `LIKE` 包含匹配；索引可由 `stream` 重建。

任务与事项独立编号（`T-xxxx`/`E-xxxx`），消息、审查、授权各自编号。授权一次性、30 分钟有效，校验类型与目标任务；任务结项必须消费 `satisfy_task` 授权。

## 前端

`src/interfaces/web/` 提供聊天工作台。

- 左侧大聊天区：输入需求或原语，Agent 正式回复与系统事件都回到这里。
- 右侧工作交互流：任务、检索、点对点、Agent 四个只读页签；打开时挤压左栏，不遮挡。
- 无“新建任务/任务结项”弹窗，无目标选择器；任务与成员变更全部走聊天原语。
- Agent 页签提供“唤醒一轮”用于恢复/调试；正常任务由原语自动派发。

## 验收

当前正式入口：

```sh
node src/interfaces/cli/main.mjs accept --stage all
```

`all` 包含 V1–V9、P1–P8 及会话、运行轨迹、停止和派发等专项。最新结果以 [验收摘要](docs/acceptance.md) 为准。

真实浏览器已走通：

1. `/add_agent @D` → 3 Agents 变 4 Agents；
2. `/new_task 原语闭环验收 | ... 与 @分配 | ... @A @B` → 生成 `T-0002`，正文里的 `@分配` 未被误判，负责人 A、参与者 A/B；
3. `/event 原语事项 | ... @B --task T-0002` → 生成挂载事项 `E-0002`；
4. `/satisfy_task T-0002 浏览器原语链验收通过` → 任务变已结项，`E-0002` 仍为待开始，验证事项/任务解耦；
5. `/remove_agent @D` → 回到 3 Agents；
6. `/help` 与右侧检索“原语事项”均正常回显命中。

边界：以上为本机离线记录模式，真实模型网络关闭，真实 provider 未验；不是独立同事验收，也不证明真实模型协作质量。浏览器验收在正式库留下 `T-0001`/`T-0002` 及 `E-0001`/`E-0002` 作为证据记录，未擅自删除正式数据。

### 真实模型尝试（baizhi / deepseek-flash）

2026-12-08 用 `https://ai-api-gateway.app.baizhi.cloud/api/openai/` + `deepseek-flash` 跑真实双 Agent 协作（A/B，C 旁观）：

- A 建 `E-0001` 并点对点请 B 审查；B 用 `reply_message` 给出“同意 + 风险”；A 原地修订并发起 `R-0001`，B 裁决通过；B 建 `E-0002` 风险事项并发起 `R-0002`，A 裁决通过；用户 `/satisfy_task T-0001` 结项。
- 结果：`T-0001` done；`E-0001` done(rev4)、`E-0002` done(rev3)；`R-0001`(A→B)/`R-0002`(B→A) 均 passed，无自审；12 个会话全部 `ended`，无 `tool_error`/`turn_limit`。
- 证据：`tmp/real-20261208/result-tools4.json`、`tmp/real-20261208/tools4.sqlite`。
- 同一体系也通过浏览器 `http://127.0.0.1:8765/` 跑通：`/new_task ... @A @B` → A 建 E-0001/E-0002 并点对点请 B → B 逐条审查 → A 发起 R-0001 → B 裁决通过 → 用户 `/satisfy_task T-0001`；7 个会话全部 `ended`，证据 `tmp/real-20261208/http.sqlite`。
- 真实尝试暴露并修复：`view` 只认 `action=query` 导致模型连续报错；`kinds` 只认原始流类型导致空结果；`satisfy_item`/`review_item` 不唤醒对方导致复核停在等待态；无工具授权时模型会把调用写成正文；`team_task`/`team_event` 的 `update` 静默忽略 `status`，模型反复尝试置 done。现分别改为参数别名、自动唤醒、开跑前快速失败、显式拒绝 `status`。首次全员广播用 `max_turns=8` 出现 3 个 `turn_limit`，提高到 12 并定向复跑后为 0。
- 边界：单机、一次运行约 4–5 分钟；消息正文是自然语言，不替代事实核验；未做多用户并发与浏览器端长时间运行。

## 依赖与历史

要求 Node ≥22.19（仓库无 engines 强制）。Pi 运行时需另装 `@earendil-works/pi-coding-agent@1.7.0`（会把 pi-agent-core/pi-ai 装成 1.7.0），启动时设 `PI_MODULES_ROOT=<安装目录>/node_modules/@earendil-works`；版本必须精确 1.7.0，否则拒绝启动。Windows 上 symlink/exec 相关验收用例会被标记 skipped，不是通过。

### 目录导航

| 路径 | 从这里找什么 |
|---|---|
| `contracts/` | API 共用的 JSON Schema。类型生成器在 `scripts/`。 |
| `src/domain/` | 任务与团队规则。 |
| `src/application/` | 会话、命令、Agent 回合、运行代次与团队协作。 |
| `src/infrastructure/` | SQLite、Pi、模型网关、配置、工具执行和运行轨迹。 |
| `src/interfaces/` | `cli/` 命令入口、`http/` 服务、`web/` Next.js 工作台。 |
| `configs/`、`tests/`、`docs/` | 模型和 Agent 预设、离线验收、接口和操作文档。 |
| `var/data/` | 正式服务当前使用的 SQLite 主库与逐会话数据库（CLI 默认值）。 |

现有模块按职责迁入。`src/domain/` 中的历史任务与团队模块仍带仓储和工具依赖，依赖方向会在抽取领域规则时逐步收敛。