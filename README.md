# Agent Team Harness

本机多 Agent 协作 Harness。当前体系为 V1–V9：一个聊天框是唯一用户入口，右侧工作交互流只读展示任务、事项、点对点消息和成员状态；用户用原语建任务、结任务、挂事项、增删 Agent。复用本机 Pi agent-core 1.7.0，不默认联网，不读取真实凭据。

详细接口见 [docs/API.md](docs/API.md)，验收见 [docs/acceptance.md](docs/acceptance.md)，操作步骤见 [docs/workflow.md](docs/workflow.md)。正式服务使用 `var/data/harness.sqlite` 及其逐会话数据库（可用 `--db` 覆盖）。一次性报告在 `tmp/`。

## 当前运行态（2026-12-15 Rust 切流）

- 正式 `http://127.0.0.1:8765/` 已切到 Rust `teamharness-r5-sealed-api serve-operations`（`release` 构建）+ `teamharness-team-runtime-host` + 受控 Pi worker；启动参数含 `--enable-full-access`。
- 起停/状态：`node scripts/rust-service.mjs start|stop|status`；PID 与日志在 `var/run/teamharness-rust.*`。
- 正式配置：`configs/teamharness.json`；模型凭据不写入配置，由启动时的本机凭据（`tokens.json` / `teamharness.credentials.json`）注入。
- 切流前已停服 checkpoint 并清理 SQLite `-wal/-shm/-journal` 侧文件；临时备份与切流证据见 `tmp/`/`docs/`。**Node 重复业务前两批已删除（HTTP server、会话应用层、atomic-file、13 个旧原型/验证文件与 interactive-demo；CLI `serve`/`agent`/本地 `api`/`accept` 已移除）；43 个 worker/Pi 依赖与陈旧的 tests 目录暂留，后续删除逐批确认。**
- 当前迁移状态、保留边界与剩余差异见 [docs/rust-node-boundary.md](docs/rust-node-boundary.md)。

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

前端地址：`http://127.0.0.1:8765/`。当前正式起停只经 `node scripts/rust-service.mjs start|stop|status`（Rust serving）。历史 Node 启动器（macOS `project-launcher` / `doc_project_startup`）说明已不再适用于当前正式服务。

### 目录迁移状态（历史：Node 入口时期）

正式启动已切至 `src/interfaces/cli/main.mjs` 和 `configs/teamharness.json`。切换时，旧 PID `82430` 的首页返回 `404`。经启动器停启后，新 PID `95371` 独占 `8765`，首页与状态接口均返回 `200`。通过 Chrome 只读核对默认会话和已保存会话历史。

- 旧 `frontend/`、`protocol/`、`backend/application/`、`backend/infrastructure/` 和 `backend/tests/` 已作为空壳目录删除；`src/interfaces/legacy-web/` 也已删除（现役静态根是 `src/interfaces/web/out`，它本就不在服务面）。`backend/data/` 仍包含主库、WAL、SHM 和 `.conversations/`。`var/data/` 是新 CLI 的默认路径，核对时尚未创建。
- 前端构建产物 `src/interfaces/web/out/index.html` 已存在，`.next/`、`node_modules/` 及嵌套前端 Git 仓也随目录迁至 `src/interfaces/web/`。
- 启动器按进程命令与工作目录核对 `entries`，旧启动文件是否还在磁盘上不影响本次认领。用实际 PID 和正式实现验证过，旧入口及双入口配置均能认领，只列新入口则不能。
- 默认会话和三个已保存会话的运行、排队均为零。停机后复查四个 SQLite 库，启动后再查无待派发、已认领或待核对记录。主库文件及路径原地保留，四个会话的消息数量在切换前后相同。
- 启动映射暂留旧、新两条 `entries`。旧 CLI、配置和页面产物已迁走，故障恢复使用新运行包。

### 正式启动切换（历史：Node 入口时期）

1. 在获准的维护窗口暂停通过桌面按钮或 CLI 发起的其他起停，并暂停聊天写入。确认广播源码与离线测试已交接、新 CLI 及 `src/interfaces/web/out/index.html` 已验证。检查各会话状态接口的 `running` 和 `queued`，以只读 SQLite 检查主库及已登记逐会话数据库的 `team_dispatch`。新服务启动会恢复派发，残留待派发项可能触发模型。
2. 在工程根的 `doc_project_startup/projects.json` 中将 `entries` 暂设为 `["frontend/cli.mjs", "src/interfaces/cli/main.mjs"]`。仅替换 `command` 中的入口为 `src/interfaces/cli/main.mjs`、`--file` 值为 `configs/teamharness.json`。保留 `--db var/data/harness.sqlite`、工程根工作目录、端口与现有环境参数。
3. 先用 `project-launcher` 的 `status TeamHarness` 确认仍认领原 PID。复查会话均空闲后执行 `stop TeamHarness`，确认端口已释放，并再次以只读方式检查持久队列。通过后执行 `start TeamHarness --no-open`。完整命令前缀为 `python3 ~/Documents/skills/skills/project-launcher/launcher.py --workspace ~/Documents/TeamHarness`。
4. 确认旧 PID 已退出，`8765` 只有一个新 PID，启动器报 `ready: true`。用只读 GET 检查首页和 `/api/v2/state`，在页面查看已有会话与历史。旧入口暂留在 `entries`，后续可在单独的配置清理中移除。
5. 本次故障恢复使用已测试的新运行包。保留双入口以核对进程归属，通过启动器修正启动参数或重建前端产物后重试。完整旧运行包缺失，旧映射仅供核对。数据库迁移另行安排。

## 团队会话

顶部下拉框切换会话，旁边的 `+` 新建。填写名称并选择一名或多名 Agent 预设后，即可进入一段空白对话。默认会话保留原历史。每个会话独立保存聊天、任务、事项、点对点消息、成员、检索索引和执行状态。刷新页面会重新打开 URL 指定的会话。

成员只能来自 Agent 版本库：先进入「Harness 管理」的 [Agents 仓库](/settings/) 创建 Agent（标识、模型配置、个人提示词、默认工具），再点顶部 `+` 从库里选成员建会话；直接用库外名字会被拒绝。`configs/teamharness.json` 的 `agent_presets` 不再是成员来源（仅旧夹具/兼容用）。

独立配置页 `/settings/` 依次展示模型供应商、Agents 仓库和 Harness 宏观提示词。展开成员卡片配置默认工具，保存为新版本，使用该成员的会话下次运行时采用最新版本。会话成员设置中取消勾选只会关闭该工具；只要仍在 `available_tools` 内，就能重新勾选。`GET /api/v2/harness` 的 `tool_catalog` 提供名称、描述和必需标记；`GET/POST /api/v2/agent-library` 查询和新增版本。`tools` 只提交已注册可选工具名；省略时默认装载全部可选工具，空数组表示不装载任何可选工具。模型供应商只绑定模型与凭据，不绑定工具集（Harness 管理保存供应商时不会写入或保留 `tools`）；工具由每个 Agent 的版本配置决定。10 个团队必需工具固定启用。新建 Agent 默认满工具，自定义时取消勾选部分工具即可。工具清单与权限完全分离：工具装载只由 Agent 版本的默认选择（以及会话内不超过该版本的启停）决定，会话权限不会删减清单；只读档等限制在工具执行时生效并使工具返回权限错误。文件操作实际能否成功受会话权限约束。

百智云预设由服务端读取 `~/Documents/Fuhua/auth_tokens.json` 的 `baizhi_api_key`。凭据缺失时，发送仍然保存聊天记录，运行状态返回 `missing_credential`。`configs/teamharness.example.json` 用于离线示例。

构建工作台用 `pnpm --dir src/interfaces/web build`，会话专项回归用 `node src/interfaces/cli/main.mjs accept --stage conversations`。

### 会话内暂时屏蔽

右侧「Agent」卡片提供「暂时屏蔽／恢复接收」，替代手动唤醒。屏蔽不删除成员、不改其他会话：中止该成员当前运行，停止接收用户和队友消息，点对点发送／回复及核查邀请会返回 `agent_blocked`。恢复不自动运行，也不补投此前消息；可发送新消息或 `@成员` 继续工作。屏蔽状态随会话持久化。

对应统一接口：`GET /api/v2/conversations/:session/agents/:agent/reception`；`PATCH` 同路径，正文 `{"blocked":true}` 或 `{"blocked":false}`。成员状态投影含 `blocked`。

每轮运行开始时附加同组队友快照（成员、版本、配置档、运行／接收状态）；状态变化以独立 `user` 角色的 Harness 通知追加，标注非用户指令，不修改已渲染消息。此策略保留消息前缀，但不保证供应商 KV cache 实际命中率。压缩成功时，检查点会保存一份最新队友快照；失败不提交新快照。

### 会话权限与列表管理

顶部“管理会话”支持打开、重命名和二次确认删除，接口 `PATCH/DELETE /api/v2/conversations/:id`。删除采用归档语义，保留审计库；检查直接读数据库，不依赖完整会话初始化，并拒绝未结束派发（含其他执行者claimed）、等待、运行和挂起工具。损坏数据库无法证明安全时拒绝删除；默认会话固定不可删除。

权限接口 `GET/PATCH /api/v2/conversations/:id/permission` 只有三档：`read-only`、`workspace-write`、`full-access`。旧 `preset` 已移除，与缺失/未知值一样返回 `valid:false`，不自动映射成任何新档位。缺失或未知权限时不渲染普通对话、不接受业务写入、聊天/运行/压缩全部拒绝；修复权限或删除仍可用。已有旧会话须用户主动选择。新会话可传 `permission_mode`，省略则为明确的只读；不支持的工作区字段拒绝创建，前端不删除字段重试。权限变化废止旧派发，运行中权限改变后旧请求与工具调用一并封闸，但不会改写成员的工具清单；被权限拒绝的工具调用返回错误结果，不产生副作用。

各档真实语义：

- `read-only`：工具白名单剔除 `write/edit/exec/bash`，文件读写仍限制在授权工作区；实际调用点再次拒绝，不只隐藏工具。
- `workspace-write`：文件工具限制在授权工作区内读写，越界返回 `path_escape`。**这只是路径限制，不是安全沙箱**：Windows 实测表明，最终文件以 share=0 独占打开后 `CreateHardLinkW` 仍可建立工作区外硬链接，随后写入会改动该别名，事后检查只能发现不能阻止；因此本档不防御同用户的敌意并发操作，凭据拒绝、多硬链接与符号链接拒绝仍按名生效。需要真实隔离时不能依赖此档。
- `full-access`：文件工具可越出工作区访问本机普通文件，但不新增工具、不开放命令执行，凭据文件（`*.credentials.json*`、`tokens.json`）、多硬链接文件、符号链接及 Windows 设备/UNC/ADS 路径一律拒绝。

`src/infrastructure/windows-workspace-io.py` 与 `tests/windows-workspace-io.test.mjs` 是隔离研究原型：其 JSON `write/edit` 固定返回 `mutation_not_isolated`，未接入生产；测试里明确保留“越界硬链接写入成功”的反例证据。生产 `workspace-write` 走的是普通文件工具加路径检查，不是该原型。

真实核查复测发现并修复：真实用量超过阈值但文本估算低于keepRecent时，逐步减小保留预算仍由Pi安全切分；新投影不信任检查点前旧usage；明确失败且无任何有效内容/工具的空assistant只从模型投影省略，原审计保留，不合成工具回执。启动恢复跳过归档，待核对裁决提交后恢复队列。

### 成员工作区配置

会话配置中可逐成员编辑提示词与思考强度，接口 `GET/PATCH /api/v2/conversations/:id/agents/:agent/settings`；`personal_prompt` 为字符串（最多30000 UTF-8字节），`null` 恢复继承 Agent 库，不改全局版本；`reasoning_effort` 为 `default/off/low/medium/high/max`，`null` 恢复模型默认（即供应商为该模型绑定的默认思考强度）。模型供应商配置中的 `reasoning_effort` 是该模型的默认思考强度，可在 Harness 管理页修改；界面按 `reasoning_options` 展示支持档位，保存携带 `revision`，旧草稿冲突不得覆盖；运行中配置变化阻止旧请求继续执行工具，新运行注入新配置。

思考强度是统一的请求格式，不按供应商或模型设置白名单：按 Pi `openai-completions` 的实现，`off` 发送 `thinking: {type: "disabled"}`，`low/medium/high/max` 发送 `thinking: {type: "enabled"}` 与 `reasoning_effort`，`default` 不发送思考字段、交由上游使用默认值。模型是否支持这些字段由上游适配。模型供应商可绑定默认思考强度（`default/off/low/medium/high/max`），成员会话配置可覆盖或恢复继承。界面始终提供这些档位，不再把未列入白名单的模型限制为只能使用默认。

测试会话完成后调用 `POST /api/v2/conversations/:id/archive` 清理列表并关闭实例，保留审计数据库；默认会话、运行/压缩/等待/排队/待核对中的会话拒绝清理，归档后旧会话接口返回不存在。不得将保留审计文件误称为磁盘已删除。

### 上下文压缩（Pi 1.7.0）

直接复用已安装 Pi coding-agent 的 `prepareCompaction`、`compact`、`buildSessionProjection` 和 `convertToLlm`，不维护另一套切分或摘要提示词。除 agent-core/pi-ai 外，现在压缩功能同样需要 `PI_MODULES_ROOT` 下的 `pi-coding-agent@1.7.0`。

**Pi 模块根现在由 Harness 管理页管理**：`GET /api/v2/harness` 的 `pi_root` 给出生效值、来源（`config`/`detected`/`unset`）、自动探测结果与各候选的缺口清单；`PATCH` 收 `{"pi_root":"<路径>"}`（传 `null` 清空，回到自动探测）。探测顺序为 环境变量 `PI_MODULES_ROOT` → 仓库 `var/pi/node_modules/@earendil-works` → npm 全局（`~/.npm-global`、`/usr/local/lib`）→ Windows `%APPDATA%\npm`，每个来源同时查平铺布局与 `pi-coding-agent` 自带 `node_modules` 的嵌套布局。保存后由宿主在每次派发 worker 时注入，**改完不必重启服务**；`rust-service.mjs` 启动时也按「配置值 → 环境变量 → 仓库默认」取根。

- `/compact @Agent [摘要侧重点]` 只排入非主要消息，不唤醒成员，待下次运行时投递。需要立即发起手动压缩时，接口为 `POST /api/v2/conversations/:session/agents/:agent/compact`，正文 `{}` 或 `{"instructions":"保留当前目标"}`。空闲且未屏蔽时可用；无足够旧历史返回 `not_needed`。摘要调用模型会消耗 token。
- 取消：手动压缩登记独立取消控制器；`/stop`、屏蔽、移除成员和定向 `@` 打断会取消对应摘要请求。取消不替代提交闸门，迟到结果仍须通过代次、配置与历史版本校验。网络实现若忽略取消信号，任务会保留锁直到实际结束，不冒报完成；无法保证供应商服务器立即停止生成或计费。本地 HTTP 断连已测，真实供应商计费未测。此任务生命周期改进参考 [Codex CompactTask](https://github.com/openai/codex/blob/main/codex-rs/core/src/tasks/compact.rs) 的取消令牌设计，不代表整个 Harness 已与 Codex 对齐。
- 自动：在供应商 profile 显式配置 `compaction`，例如 `{"enabled":true,"contextWindow":65536,"reserveTokens":16384,"keepRecentTokens":20000}`。窗口必须按实际模型填写；示例不代表模型能力检测结果。未配置时不自动触发。项目覆盖层不可扩大该配置。
- 预算：团队运行启用自动压缩后，以 token 窗口替代旧 `max_context_chars` 字符闸门；固定规范与个人提示词计入触发及发送前检查。未启用自动压缩或非团队运行仍保留原字符闸门。预留量必须覆盖 `max_output`。
- 触发：模型请求前按 Pi token 估算及预留阈值检查，工具结果已追加后再切分，不拆工具结果。旧历史生成摘要并保留近期消息；再次压缩合并旧摘要。
- 保存：原始消息不删除，追加摘要检查点与保留边界。模型请求使用压缩投影，同会话同 Agent 后续运行接续；重开数据库恢复相同投影。失败、取消或并发变更不提交过期摘要。
- 历史存储：消息与检查点逐条写入 SQLite `context_log_entry`，版本与检查点计数存于 `context_log_meta`；常规投影、重复压缩只加载最新检查点的保留尾部，完整审计读取仍可获取全部条目。已迁移历史的读取使用 WAL 一致只读快照，不抢占写锁。状态查询只读元数据；未迁移旧记录在 SQLite 内计算检查点信息，不把整份 JSON 加载到 JS。
- 升级：实际使用历史时，在单事务中从旧 `records` JSON 迁移，失败回滚；原记录保留为迁移时快照，之后不再同步。首次迁移仍有一次全量解析开销，完整审计读取仍有全量内存成本。上线前须离线备份数据库；新格式发生写入后，不能直接回退旧版继续运行（旧版只见过期快照）；目前没有自动反向迁移命令。保留归档不代表限制磁盘增长，也不保证每类场景都更快。
- 缓存：普通请求只追加；压缩时重建摘要和保留尾部，固定规范和个人提示词独立注入。摘要采用 Pi 一次性摘要策略；供应商特定缓存参数仅在适配器支持时有效，未测量 KV 命中率，不保证压缩前历史缓存继续命中。
- 溢出恢复：启用自动压缩的团队运行中，沿用 Pi 的 `isContextOverflow`／`isRecoverableLength` 判据。HTTP 400/413/422 的正文只在内存分类，匹配明确溢出模式才允许恢复；提前 `length` 必须有可信 token 用量且输出小于原始上限。每次运行最多一次强制压缩并重新请求，不将放弃的响应加入模型历史，不重新执行已经完成的工具。该路径不叠加旧的提高输出上限重试。用量未知、401、正常输出耗尽、摘要失败或取消不自动重试。截断工具批次仍整批零执行并停止，不恢复解析半截参数。流式用量尚不识别，因此流式 `length` 不触发恢复。
- 边界：最新单条输入无法安全压缩或压缩后仍超阈值时明确停止，不静默丢弃。Rust 命令解析模式尚未支持 `/compact`；当前正式 Node/JS 解析入口支持。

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

## 修复验收纪律

运行链路修复必须完成“复现 → 修复 → 回归 → 部署 → 真实模型对话 → 浏览器/API复核”的闭环；确定性模拟全绿不替代真实对话。真实验收使用独立会话，保留请求、工具实际结果、终态与公开回复证据，不扩大工具授权，不改写原报错记录。至少覆盖正常收发、原始问题请求及修复涉及的拒绝/失败边界；未完成部署或真实验证时明确报告执行中。`read` 读取目录的 `not_file` 是无未知副作用的可解释拒绝，不代表提供目录枚举；越界、权限及未知执行失败不因该规则放行。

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