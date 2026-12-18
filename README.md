# Agent Team Harness

本机多 Agent 协作 Harness。当前体系为 V1–V9：一个聊天框是唯一用户入口，右侧工作交互流展示任务、事项、点对点消息和成员状态，并可控制任务的 Goal；用户用原语建任务、结任务、挂事项、增删 Agent。复用本机 Pi agent-core 1.7.0，不默认联网，不读取真实凭据。

## Skills 与 Goal

Harness 默认从 `~/.agents/skills` 探测单层技能目录；可在 Harness 设置中配置 `skills_root`。每个 Agent 版本可声明 `skills`，会话成员只能进一步收窄。运行时通过 `skill` 工具按名称按需读取对应 `SKILL.md`，不授予额外工具或文件权限。

Goal 以聊天原语创建：`/goal @agent1 @agent2 目标文本`，同一行点名的成员并行推进；多行可创建多个目标，空闲成员可以推进其他目标。默认不限轮，可选 `--max-rounds=5`（范围 1–100）。全员完成确认跨轮累积，未完成成员连续三轮均无新增报告时暂停。使用 `/goal pause G-0001`、`/goal resume G-0001`、`/goal cancel G-0001` 和 `/goal list` 管理目标。

详细接口见 [docs/API.md](docs/API.md)，回归命令见[验收](#验收)，操作步骤见 [docs/workflow.md](docs/workflow.md)。正式服务使用 `var/data/harness.sqlite` 及其逐会话数据库（可用 `--db` 覆盖）。一次性报告在 `tmp/`。

## 当前运行态

本机 `http://127.0.0.1:8765/` 是唯一入口。正式重启先确认空闲并停止旧进程，再用 Node 24 执行 `TEAMHARNESS_ENABLE_FULL_ACCESS=1 node scripts/serve-persistent.mjs var/releases/persistent-5`（更新时指定含已验证 `package` 和 `web` 的新发布目录）。该变量允许用户选择不受沙箱限制的完全访问，不改变已有会话的权限；不需要此选项时省略变量。复用正式库和 `var/workspaces/default`，不重新初始化，不清理用户创建的 Agent、会话或工作区。`scripts/acceptance-run.mjs` 仅用于独立验收，不用于正式重启。仅按明确绑定的测试 ID 隔离实验，记录保存在 `tmp/acceptance-campaigns/`。

Rust 提供 HTTP 服务并管理派发，Node 继续承载 Pi worker。现役依赖和保留边界见 [运行时边界](docs/runtime-boundaries.md)。

## 用户入口

源码中的工作台支持本地 `/permissions` 和 `/help permissions`，用于当前会话的权限档位（不是成员设置），不发聊天消息；成员增删走 `/add_agent`、`/remove_agent`。可选工具不超出预设；目录浏览与命令执行都走 `bash`。

在仓库根目录执行。前端依赖通过锁文件安装，模型配置从 `configs/teamharness.example.json` 起步。部署时将本地配置保存在 `configs/teamharness.json`。Pi 依赖的版本和加载方式见下方运行要求。

```sh
pnpm --dir src/interfaces/web install --frozen-lockfile
pnpm --dir src/interfaces/web build
node src/interfaces/cli/main.mjs help
node src/interfaces/cli/main.mjs config --file configs/teamharness.example.json
# 仅在数据库不存在时初始化；不会覆盖旧库。
node src/interfaces/cli/main.mjs init-db --db var/data/harness.sqlite
HARNESS_RUNTIME_MODE=rust-http HARNESS_RUST_HTTP_ORIGIN=http://127.0.0.1:8765 \
  node src/interfaces/cli/main.mjs api --path /api/v2/state
```

前端地址：`http://127.0.0.1:8765/`。独立测试流程见 [实战验收批次](docs/acceptance-campaign.md)。

## 团队会话

顶部下拉框切换会话，旁边的 `+` 新建。填写名称并选择一名或多名 Agent 预设后，即可进入一段空白对话。默认会话保留原历史。每个会话独立保存聊天、任务、事项、点对点消息、成员、检索索引和执行状态。刷新页面会重新打开 URL 指定的会话。

成员只能来自 Agent 版本库：先进入「Harness 管理」的 [Agents 仓库](/settings/) 创建 Agent（标识、模型配置、个人提示词、默认工具），再点顶部 `+` 从库里选成员建会话；直接用库外名字会被拒绝。`configs/teamharness.json` 的 `agent_presets` 不再是成员来源（仅旧夹具/兼容用）。

独立配置页 `/settings/` 依次展示模型供应商、Agents 仓库和 Harness 宏观提示词。成员默认工具保存在 Agent 版本中；会话可在 `available_tools` 范围内收窄，供应商不配置工具。`GET /api/v2/harness` 的 `tool_catalog` 提供名称、描述和必需标记，必需工具始终启用。Agent 版本省略 `tools` 时装载全部可选工具，空数组表示不装载可选工具。权限档位不删减清单，而是在工具执行时生效。

百智云预设由服务端读取 `~/Documents/Fuhua/auth_tokens.json` 的 `baizhi_api_key`。凭据缺失时，发送仍然保存聊天记录，运行状态返回 `missing_credential`。`configs/teamharness.example.json` 用于离线示例。

构建工作台用 `pnpm --dir src/interfaces/web build`，会话和隔离批次专项回归用 `node --test tests/acceptance-*.test.mjs`。

### 会话内暂停活动

右侧「Agent」卡片提供「暂停活动／恢复活动」，替代手动唤醒。暂停活动不删除成员、不改其他会话：中止该成员当前运行，停止接收用户和队友消息，点对点发送／回复及核查邀请会返回 `agent_blocked`。恢复不自动运行，也不补投此前消息；可发送新消息或 `@成员` 继续工作。暂停活动状态随会话持久化。

对应统一接口：`GET /api/v2/conversations/:session/agents/:agent/reception`；`PATCH` 同路径，正文 `{"blocked":true}` 或 `{"blocked":false}`。成员状态投影含 `blocked`。

每轮运行开始时附加同组队友快照（成员、版本、配置档、运行／接收状态）；状态变化以独立 `user` 角色的 Harness 通知追加，标注非用户指令，不修改已渲染消息。此策略保留消息前缀，但不保证供应商 KV cache 实际命中率。压缩成功时，检查点会保存一份最新队友快照；失败不提交新快照。

### 会话权限与列表管理

顶部“管理会话”支持打开、重命名和二次确认删除，接口 `PATCH/DELETE /api/v2/conversations/:id`。删除采用归档语义，保留审计库；检查直接读数据库，不依赖完整会话初始化，并拒绝未结束派发（含其他执行者claimed）、等待、运行和挂起工具。损坏数据库无法证明安全时拒绝删除；默认会话固定不可删除。

权限接口 `GET/PATCH /api/v2/conversations/:id/permission` 只有三档：`read-only`、`workspace-write`、`full-access`。旧 `preset` 已移除，与缺失/未知值一样返回 `valid:false`，不自动映射成任何新档位。缺失或未知权限时不渲染普通对话、不接受业务写入、聊天/运行/压缩全部拒绝；修复权限或删除仍可用。已有旧会话须用户主动选择。新会话可传 `permission_mode`，省略则为明确的只读；不支持的工作区字段拒绝创建，前端不删除字段重试。权限变化废止旧派发，运行中权限改变后旧请求与工具调用一并封闸，但不会改写成员的工具清单；被权限拒绝的工具调用返回错误结果，不产生副作用。

各档真实语义：

- `read-only`：不授予 `write`、`edit` 或 `bash`；文件读取限在授权工作区，实际调用点再次校验权限。
- `workspace-write`：文件工具限制在授权工作区内读写，越界返回 `path_escape`；Windows 文件工具的路径检查不防御同用户的敌意并发操作。`bash` 必须在沙箱内运行，沙箱不可用时拒绝执行。
- `full-access`：文件工具可访问工作区外的普通文件，仍受其各自的路径检查约束；获授权的 `bash` 直接使用宿主 Bash，不受工作区文件限制。

真实核查复测发现并修复：真实用量超过阈值但文本估算低于keepRecent时，逐步减小保留预算仍由Pi安全切分；新投影不信任检查点前旧usage；明确失败且无任何有效内容/工具的空assistant只从模型投影省略，原审计保留，不合成工具回执。启动恢复跳过归档，待核对裁决提交后恢复队列。

### 成员工作区配置

会话配置中可逐成员编辑提示词与思考强度，接口 `GET/PATCH /api/v2/conversations/:id/agents/:agent/settings`；`personal_prompt` 为字符串（最多30000 UTF-8字节），`null` 恢复继承 Agent 库，不改全局版本；`reasoning_effort` 为 `default/off/low/medium/high/max`，`null` 恢复模型默认（即供应商为该模型绑定的默认思考强度）。模型供应商配置中的 `reasoning_effort` 是该模型的默认思考强度，可在 Harness 管理页修改；界面按 `reasoning_options` 展示支持档位，保存携带 `revision`，旧草稿冲突不得覆盖；运行中配置变化阻止旧请求继续执行工具，新运行注入新配置。

协议在供应商层 `providers.<name>.api` 设置，同一供应商下所有模型继承，模型不能覆盖。省略时使用 `openai-responses`（请求 `/responses`）；只接受旧协议的网关显式设置 `openai-chat-completions`（请求 `/chat/completions`）。已有显式配置不变，请求失败也不会换协议重试。Responses 以 `store: false` 请求，会话及工具调度仍由 Harness 管理。

思考强度仍可为每个模型或会话成员设置。`default` 不传额外字段；Responses 使用 `reasoning.effort`（`off` → `none`，`max` → `xhigh`），Chat Completions 保留现有的 `thinking` 与 `reasoning_effort`。上游不支持某一档时可使用 `default`。

测试会话完成后调用 `POST /api/v2/conversations/:id/archive` 清理列表并关闭实例，保留审计数据库；默认会话、运行/压缩/等待/排队/待核对中的会话拒绝清理，归档后旧会话接口返回不存在。不得将保留审计文件误称为磁盘已删除。

### 上下文压缩（Pi 1.7.0）

现行 `POST /api/v2/conversations/:session/agents/:agent/compact` 调用 Pi 的 `prepareCompaction` 和 `compact`，正文为 `{}` 或 `{"instructions":"保留当前目标"}`。成员应空闲且未暂停接收；没有可压缩的历史时返回 `not_needed`。摘要调用可能消耗模型 token。

模型上下文按会话和 Agent ID 持续追加到 `context_log_entry` / `context_log_meta`。每轮结束时一起提交新消息、工具回执和已读位置。重新唤醒、移除再加入或正常重启后继续使用该历史，当前权限和提示词单独加载。手动与自动压缩都追加摘要检查点，保留原始历史。仅在隔离调试时使用 `--reset-work-history` 归档并清空指定 `work` 的历史，不用于日常重启。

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

消息分三类：

- 中断响应：`@Agent` 或 `@all` 取消被点名成员当前的运行，先置为空闲，再用新消息唤醒。
- 装填：普通聊天、私信、团队广播、常规后台工具结果可唤醒空闲成员。忙碌成员照常执行已生成的工具批次，下一次推理时读取新消息。若已调用 `stop_working`，尚未读取的装填消息会再次唤醒成员。
- 延迟：面向用户的广播立即展示给用户，但不唤醒队友。队友在下一条可唤醒消息到来时一并读取。广播冲突通知也不单独唤醒发送者，须与未读广播一起处理。

| 工具 | 用途 |
|---|---|
| `send_message` | `targets` 私信，或 `reply_to` 按私信 ID 回复 |
| `broadcast` | `audience=user` 向用户发言，`audience=team` 通知队友 |
| `stop_working` | `stop` 结束本轮；`handoff` 交还控制权 |
| `trace` | 搜索消息；`history` 查询成员工具调用与状态 |
| `read` / `write` / `edit` / `bash` | 按权限提供的工作区工具 |

工具默认同步。传入 `async: true` 可在后台执行，回执自动送达，无需额外工具。

广播按会话串行提交。若发送者尚未读到其他成员已提交的广播，本次发送不生效，由发送者结合最新内容决定是否重发。

## API

页面与 CLI 都访问同一个 Rust HTTP 服务：

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v2/state` | 当前成员、任务、事项、消息、流、Agent 状态 |
| `POST /api/v2/chat` | 普通消息或原语；原语不接受 `grant`/`targets` |
| `POST /api/v2/stop` | 用户硬停止 |
| `POST /api/v2/view` | 倒排检索，可带 `include_session` |

点对点正文只进入目标成员的收件箱。协商时可附 `type`、`subject`、`references` 和 `evidence`。

## 数据层

SQLite 表：`ledger_task`、`ledger_event`、`ledger_message`、`ledger_review`、`ledger_grant`、`ledger_agent_state`、`ledger_roster`、`stream`，以及 FTS5 trigram 索引 `ledger_search`。中文检索 ≥3 字走 `MATCH` + `bm25`，2 字降级为 `LIKE` 包含匹配；索引可由 `stream` 重建。

任务与事项独立编号（`T-xxxx`/`E-xxxx`），消息、审查、授权各自编号。授权一次性、30 分钟有效，校验类型与目标任务；任务结项必须消费 `satisfy_task` 授权。

## 前端

`src/interfaces/web/` 提供聊天工作台。

- 左侧大聊天区：输入需求或原语，Agent 正式回复与系统事件都回到这里。
- 右侧工作交互流：任务、检索、点对点、Agent 四个只读页签；打开时挤压左栏，不遮挡。
- 无“新建任务/任务结项”弹窗，无目标选择器；任务与成员变更全部走聊天原语。
- Agent 页签提供“暂停活动／恢复活动”；恢复不自动派发。

## 验收

当前正式入口：

```sh
node --test --test-concurrency=1 tests/*.test.mjs
cargo test --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
cargo test --manifest-path src/prototypes/permission-policy/Cargo.toml
cargo test --manifest-path src/prototypes/parse-command/Cargo.toml
cargo test --manifest-path src/prototypes/team-runtime-host/Cargo.toml
node tests/r5-rust-permission.mjs
node tests/p7-write-tools-and-self-review.mjs
```

实战验收按[隔离批次说明](docs/acceptance-campaign.md)运行；[旧验收摘要](docs/acceptance.md)仅保留历史结果，旧 Node `accept --stage` 入口已退役。

## 修复验收纪律

运行链路修复必须完成“复现 → 修复 → 回归 → 部署 → 真实模型对话 → 浏览器/API复核”的闭环；确定性模拟全绿不替代真实对话。真实验收使用独立会话，保留请求、工具实际结果、终态与公开回复证据，不扩大工具授权，不改写原报错记录。至少覆盖正常收发、原始问题请求及修复涉及的拒绝/失败边界；未完成部署或真实验证时明确报告执行中。`read` 读取目录的 `not_file` 是无未知副作用的可解释拒绝，不代表提供目录枚举；越界、权限及未知执行失败不因该规则放行。

## 依赖与历史

要求 Node ≥22.19；运行 `npm ci --ignore-scripts` 安装锁定的 Pi 依赖。

### 目录导航

| 路径 | 从这里找什么 |
|---|---|
| `contracts/` | API 共用的 JSON Schema。类型生成器在 `scripts/`。 |
| `src/domain/` | 任务与团队规则。 |
| `src/application/` | 会话、命令、Agent 回合、运行代次与团队协作。 |
| `src/infrastructure/` | SQLite、Pi、模型网关、配置、工具执行和运行轨迹。 |
| `src/interfaces/` | `cli/` 命令入口、`web/` Next.js 工作台；HTTP 服务位于 `src/prototypes/r5-sealed-api/`。 |
| `configs/`、`tests/`、`docs/` | 模型和 Agent 预设、离线验收、接口和操作文档。 |
| `var/data/` | 正式服务当前使用的 SQLite 主库与逐会话数据库（CLI 默认值）。 |

现行任务与事项写入由 Rust 宿主处理；Node/Pi worker 保留模型、工具注册与上下文相关逻辑。
