# API 与 CLI

## Harness 成员主题色

`GET /api/v2/harness` 返回 `agent_colors`（Agent ID → 色相）。`PATCH` 例：`{"agent_colors":{"Fuhua":195},"expected_revision":"当前 revision"}`。色相为 `0–359` 的整数；传 `null` 仅清除对应 Agent 的自定义色，不影响其他成员。配色存放于 Harness 配置，不创建 Agent 版本，不影响模型或工具权限。

## Rust 会话：Goal 与 Skills

- `POST /api/v2/conversations/{id}/chat` 传 `{"text":"/goal @A @B 实现并验收 --non-blocking\n/goal @B 复查文档 --max-rounds=5","run":true}`。成员在会话并发额度内共同推进，同一成员的多个派发不重叠。默认不限轮（`max_rounds: null`），可显式限制为 1–100 轮。控制命令单独发送：`/goal pause G-0001`、`/goal resume G-0001`、`/goal cancel G-0001`；查询 `/goal list`。
- 独立循环保护：所有未完成成员连续三轮未提交新报告（缺失或重复上一份正文）时可恢复地暂停，保留已完成确认。它不限制单轮工具调用，也不判断产物是否合格。
- 返回 `kind: "goal"`、`deferred`、`goals`。会话状态的 `goals[]` 包含 `id, objective, agents, status, round, max_rounds, reason, member_status, non_blocking`。`member_status` 按成员区分 `pending`、`running`、`waiting`、`reported`、`done`、`exhausted`、`blocked`。`running` 可暂停，`paused`、`blocked` 可申请恢复，`completed` 可由成员撤回确认，`cancelled`、`limit` 为终态。
- `/goal edit G-0001 新目标内容` 修改并继续未取消的目标。多行内容用 JSON 字符串传入。替换原派发、使旧目标待答问题失效，保留编号、成员、轮数上限及阻塞设置，所有成员从第 1 轮重新确认。不会撤销已执行的操作。
- 仅非阻塞目标接受 `[GOAL_EXHAUSTED] 已完成证据、未完成项和继续条件`。它表示整个目标尚未达成但当前可推进工作已耗尽，不表示工具故障、等待结果或个人分工完成。全员独立确认耗尽后为 `blocked`，`reason` 列出各方理由。成员以 `[GOAL_RESUME] G-0001 原因` 撤回本人确认，用户 `/goal resume G-0001` 则让全员重新评估耗尽结论。
- 全体均已表态但 `done` 和 `exhausted` 并存时，带各方证据重新派发一次共同复核；仍然意见不一则 `paused`，不计为完成或一致耗尽。复核发现新工作时按普通进展继续调度。
- 多人受阻时 `reason` 按成员列出阻塞原因，待核对派发附编号和诊断码。待核对未解除前，不能直接恢复该成员参与的目标。
- 成员在目标派发中向用户广播 `[GOAL_DONE] 证据` 后，完成确认跨轮有效。普通进展和私信不撤销确认。全员确认后目标完成。本人可向用户广播 `[GOAL_RESUME] G-0001 返工原因` 撤回确认并重新参与，其他成员的确认不变。这不同于用户的 `/goal resume`。
- `broadcast(audience=user)` 汇报进度和结果，用户在主对话的追问不会结清问题。`ask_for_confirmation({background, question, options, async?})` 提供至少两个选项。同步调用让出执行槽，答复后目标成员继续原轮；`async:true` 允许先做独立工作，确认后仅向提问者装填工具结果。
- `state.questions` 保留问题和已确认的答案。`/goal answer Q-0001 "答复内容"` 的内容是 JSON 字符串，不能重复确认。问题及答复不写入聊天或 `trace` 检索。`/goal questions off|on` 控制会话提问；`/goal nonblocking|blocking G-0001` 控制指定目标。禁用时自动处理相应待答问题，会话禁问优先，不改变执行权限。
- `PATCH /api/v2/harness`：`skills_root` 为受信任的绝对目录，`null` 恢复默认值；与其他设置一样携带 `expected_revision`。Agents 仓库的 `skills` 定义默认技能和可选范围。会话成员 PATCH 传 `skills` 数组指定本会话启用的子集，`[]` 全部关闭，`null` 恢复继承。GET 返回 `available_skills`、`skills`（实际选择）和 `skills_inherited`。模型调用 `skill({name})` 取说明，不接受文件路径。

当前用户路径是 V1–V9：一个聊天框、斜杠原语、会话级 Agent 增删、任务/事项解耦。CLI 与网页都通过 Rust HTTP 服务访问会话。本机受信入口不提供远程多用户身份认证。

统一 CLI：在工程根 `~/Documents/TeamHarness` 执行 `node src/interfaces/cli/main.mjs`。

## 会话成员权限

`GET /api/v2/conversations/:id/agents/:agent/settings` 返回有效 `tools`、`available_tools`、固定 `core_tools`、`agents_md` 与 `defaults`。同路径 `PATCH` 可更改 `tools`、`skills`、`agents_md`、`personal_prompt` 或 `reasoning_effort`，值设 `null` 恢复继承。工具列表是当前 Agent 版本上限内的无重复选择；固定信道不受覆盖。目录浏览与命令执行都走 `bash({command, timeout?})`，执行时由会话档位授权。

网页 `/permissions` 和 `/help permissions` 是本地入口，不提交聊天。

模型未配置预算时使用 `context_window=1048576` 和 `max_output=131072`；显式非法值拒绝，供应商实际容量小于默认值时应单独覆盖。状态中的 `agents[].context_budget` 返回有效窗口和单次输出上限，`agents[].compaction` 返回自动压缩状态及检查点计数。

每个会话按 Agent ID 独立追加模型上下文。空闲、重新派发、后台唤醒、移除后重新加入和正常服务重启均延续已完成轮次的历史。系统、工作区和个人提示以及工具权限按当前配置加载，不把旧权限写回。不同会话不共享上下文。

自动压缩是运行机制，旧配置的 `compaction.enabled=false` 不再关闭它。请求接近窗口时，Pi 摘要可安全移出的历史并保留近期消息和工具配对，原始聊天与工具记录不变；若固定提示或不可安全压缩的尾部仍超限，返回 `context_limit`，不静默裁剪。后续派发从最新压缩检查点及保留的历史继续。

## 团队会话 API

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v2/conversations` | 返回 `sessions` 和可选 `presets`。预设包含 `id`、`profile`、`model`、`tools`、`network` 和 `run_status` |
| `POST /api/v2/conversations` | 接收 `{"title":"会话名称","agents":["A","B"]}` 并创建空白会话。仅初始化成员 |
| `GET /api/v2/conversations/:id` | 读取会话目录记录 |
| `GET /api/v2/conversations/:id/trace` | 读取当前会话的脱敏运行轨迹；`default` 可用 |
| `GET /api/v2/conversations/:id/agents/:agent/transcript` | 成员视角记录；工具调用和即时回执用同一派发内的 `call_ref` 配对，异步接单与跨派发结果用 `job_id` 配对。旧记录可能没有这些字段 |
| `GET /api/v2/conversations/:id/agents/:agent/transcript?view=monitor` | 轮询用摘要：返回最近 200 条成员可见消息的条数、末条序号、最新派发及最近 24 条条目元数据。思考与回复的 `text_bytes` 为已保存文本的 UTF-8 字节数；不返回思考、回复正文、工具参数或输出 |
| `/api/v2/conversations/:id/<resource>` | 当前会话的 V2 API，例如 `GET …/state`、`POST …/chat`、`POST …/view`、`POST …/stop` |

`default` 指向原业务库。既有 `/api/v2/*` 调用和旧 P 阶段 API 继续使用原库。旧 `/api/sessions` 指的是单次 Agent 执行记录，团队会话用 `/api/v2/conversations`。

新会话数据库保存在主库同位置的 `<主库文件名>.conversations/` 下。任务、事项和消息的编号只在同一会话内有意义。成员名通过启动配置的 `agent_presets` 映射到 profile。省略映射时，A、B、C 继承启动时选用的 profile。变更服务配置后，已保存会话继续使用成员名对应的当前配置。新会话中的 `/add_agent` 只能加入该目录已有的预设。

`run_status` 取值为 `ready`、`offline` 或 `missing_credential`。会话状态含整体和各 Agent 的状态；`pending_async_tools` 统计尚未结算的异步工具，`pending_background_waits` 统计仍可唤醒后续派发的订阅。`background_waits` 列出同一批等待的成员、派发编号、类型（`event`、`review`，旧记录还可能有 `timer`）及 Unix 毫秒截止时间，不返回标签、订阅对象编号或结果。普通聊天及可派发命令的回执含本次目标的状态。`ready` 表示服务已允许联网且可读取凭据。网关实际响应结果由运行记录反映。

`running_dispatches` 与 `running` 来自同一批当前代次、当前宿主已领取的派发。每条只返回 `agent`、`dispatch`、`kind`；类型为 `goal`、`goal_resume`、`async_result`、`background_resume`、`peer_message` 或 `other`，不含指令或回执正文。

### 运行轨迹

响应契约见 [`contracts/trace.schema.json`](../contracts/trace.schema.json)。轨迹按会话隔离，`seq` 只在本会话内有效。`limit` 默认 `100`、范围 `1–200`；分页用 `after` 排除已读 `seq`。首次打开可用 `recent=1` 取最新一页；显式传 `after` 时按游标读取，不再使用 `recent`。两种方式都按 `seq` 升序返回。`next_cursor` 取末条 `seq`，空页则沿用 `after`（省略时为 `0`）；无需在会话间共享游标。

运行根事件以 `run_id` 作为 `step_id`，`parent_step_id` 为 `null`。工具步骤复用同一个 `step_id` 来配对开始和结束，父步骤指向运行根。`at` 是 Unix 毫秒。失败只返回固定 `code` 和可选的已声明工具名，不返回供应商错误原文、工具调用 ID、参数、输出或对话正文。Pi 本地处理的工具（包括本地参数拒绝）在收到最终结果时补齐这对事件；转交宿主的工具仅由宿主记录。无法解码的模型工具调用只产生 `run_failed`，不会伪造 `tool_started`；已结束的工具失败可与后续运行成功同时出现（如允许的工具修正）。

首次读取或执行时，从现有 SQLite 运行记录一次性生成历史投影，不改原记录。旧会话按一条运行汇总回填；时间使用最早/最后可用事件记录。历史 `tool_finished` 只表示存在结束记录，不能证明工具成功，因为旧记录未保存逐步结果分类。新记录在运行和工具事件写入时同步产生。本阶段不恢复崩溃后缺失的结束事件，也不重放工具。

模型请求遇到连接失败、传输中断、请求超时或 HTTP 408/502/503/504，默认在 1、2、4、8、16 秒后各重试一次（模型档 `retries` 为 0–5，默认 5）。重试仅重发当前模型请求，不重复已执行工具；停止执行会取消等待。Agent 视角的 `provider_error` 显示逐次失败原因和重试安排，含脱敏后的底层异常链或供应商错误信息，超过 32768 字符会标明截断。诊断不作为消息发送给模型，也不写入通用轨迹和监控摘要。

模型请求超时耗尽重试后记为 `run_failed` / `provider_timeout`；宿主确认结束的工具超时记为 `tool_failed` / `tool_timeout`。工具超时并不代表副作用已撤销，不据此自动重试。

模型连接失败或中断、响应格式无效或流缺少终态、供应商在响应内显式报错分别记为 `provider_transport_error`、`provider_protocol_error`、`provider_in_band_error`。这些记录不含供应商响应正文或原始错误码；未细分的失败仍用 `provider_error`。

## 当前 V2 API

| 方法与路径 | 说明 |
|---|---|
| `POST /api/v2/chat` | 普通消息或原语。文本以 `/` 开头时由 Harness 解析；原语不接受 `grant`/`targets` |
| `GET /api/v2/state` | 成员、任务、事项、消息、流、Agent 状态 |
| `POST /api/v2/stop` | 用户硬停止当前团队会话中正在运行的 Agent |
| `POST /api/v2/view` | 倒排检索；`include_session` 可附加指定 Agent 会话 |
| `POST /api/v2/run` | 手动唤醒指定 Agent；用于恢复/调试 |

成员、任务、事项及消息统一读 `state`；成员变更、任务建结和用户新建事项通过 `chat` 原语。旧资源路径返回 `410`。

原语：

```text
/new_task 标题 | 目标 | 验收 @A @B
/new_task 目标描述 @A @B
/satisfy_task T-0001 结项证据
/event 事项标题 | 说明 @A @B [--task T-0001]
/add_agent @C
/remove_agent @C
/list_agent
/stop
/help
```

- `@提及`只认命令结尾连续段；正文中的 `@` 保留。无 `@` 时任务/事项默认全员。
- 任务 `owner` 是首个 `@成员`，`participants` 是全部 `@成员`；未知成员报 `targets`。
- `/new_task` 和 `/satisfy_task` 是创建及结项 V2 任务的用户入口。命令内部立即消费相应授权。两者均从 Agent 工具注册表移除，旧工具配置和覆盖自动过滤。
- `POST /api/v2/conversations/:id/chat` 的 `/new_task` 可附带 `request_id`，长度 1–128，只接受英文字母、数字和 `._:-`。`POST /api/v2/chat` 对应默认会话并共享其键空间。省略键沿用旧客户端行为。该字段只用于 `/new_task`。
- 键按会话隔离。首次成功时，任务、授权、流水和回执在同一 SQLite 事务中提交。以去除首尾空白的 `text` 和生效的 `run` 判定请求是否相同。同键不同请求返回 HTTP 400 和 `idempotency_conflict`，遵循现有 API 错误映射。
- 同键重放返回原任务、消息和授权快照，附 `replayed: true`、`stopped: []`、`dispatched: false`。首次建单在同一 SQLite 事务提交任务、授权、用户消息、回执及适用的派发意图。`dispatched: true` 表示意图已提交，实际运行状态见会话状态。
- Agent 增删只改 `ledger_roster`，不建独立任务；移除运行中的 Agent 会中断其会话并清理队列。
- `/list_agent` 返回当前会话的 `participants`。`/help` 返回全部命令的语法、示例和规则。两者都返回 `help` 文本并追加 `kind: "system"` 的流记录，正文在 `payload.help`。查询不进入 Agent 对话上下文，也不停止、排队或派发工作。
- 事项可挂任务或独立存在；事项结项不改变任务状态，任务结项也不要求事项先结项。

派发意图与会话共享数据库，并使用会话的运行代次。服务启动恢复当前代次的 `pending`。已经 `claimed` 且持有进程已退出的记录转为 `needs_check`，通过 `/state` 的 `dispatch_needs_check` 暴露，包括 Agent、代次、上下文和已关联的单 Agent 运行 ID。当前代次中，同一 Agent 的后续排队也会等待核对，以免再次装载未知执行的输入。硬停止废弃旧代次的未完成派发，并保留已发现的待核对记录。历史内存队列中的意图无持久化来源。

`POST /api/v2/chat` 普通消息示例：

```json
{"text":"请核对这份方案，先给证据再下结论","run":true}
```

聊天在当前会话的 SQLite 写事务中记录全员共享的 `user` 消息及派发意图。不带 `@` 时，空闲成员立即处理，忙碌成员在当前工具批次完成后的下一次推理前装填；若 `stop_working` 结束本轮时仍未读，则另开一轮。有效 `@Agent` 只打断选中的成员；`@all` 打断当前会话全员。所有成员仍收到消息。`run:false` 只记录延迟消息，不创建派发，正文里的提及也不打断成员。HTTP 回执不等待模型。

`broadcast({text,audience:"team"})` 向队友发送 `team_broadcast`，同事务写入唤醒意图。发送者取自当前运行，收件人取事务内成员名单并排除发送者。若忙碌成员已通过装填收到消息，宿主依据已读游标消解排队意图，不重复唤醒。

`broadcast({text,audience:"user"})` 立即向用户提交 `speech`，不唤醒空闲队友。两种广播共用串行提交检查：若发送者尚未读到其他成员的广播，本次不发送。`channel_conflict` 工具错误唤醒调用者，包括异步调用者。按工具调用、对应广播、工具错误的顺序继续推理，结合最新广播决定是否重发、重发什么内容。Chat Completions 将广播与错误按此顺序合并为一条工具结果，保证调用与回执相邻。

正式发言保留在用户流、用户检索和原运行记录中。Agent 共享搜索过滤正式答复和历史副本；`include_session` 仅适用于用户侧检索接口。

`Runtime` 通过 `kernel.execute(settings, prompt, options)` 调用 Pi 适配器。团队运行合并预设提示词、项目说明、团队约定与会话授权的技能目录。`pi-context` 沿用 `AGENTS.override.md`、`AGENTS.md` 等查找顺序。同步 `stop_working({reason})` 将 `reason` 作为公开进展广播并置为空闲，队友下次唤醒时同步。界面按发送者渲染「{成员名}暂停当前工作」。此通知不代替目标确认。裸回复只存内部运行记录，首次触发一次内部提醒。

`send_message` 与 `send_message({reply_to,text})` 异步投递。消息和每位收件人的唤醒意图同事务提交。空闲收件人可立即运行，已有运行的收件人在下一可用模型轮按流水顺序读取。收件人的持久收件箱游标消解已送达的排队意图。若当前运行直接结束，未送达意图可唤醒下一次运行。历史回复等待会在恢复时清理，事项核查等待继续生效。点对点正文只预装给收件人，团队流和队友会话查询屏蔽正文。

数据层：SQLite 表 `ledger_task`、`ledger_event`、`ledger_message`、`ledger_review`、`ledger_grant`、`ledger_agent_state`、`ledger_roster`、`stream`；FTS5 trigram 索引 `ledger_search`。中文 ≥3 字走 `MATCH`+`bm25`，2 字降级 `LIKE`。

固定团队工具为 `send_message`、`stop_working`、`team_task`、`team_event`、`trace`。可选工作区工具为 `read`、`write`、`edit`、`bash`。`send_message` 必须且只能指定 `audience`、`targets`、`reply_to` 之一。工具身份由运行时绑定。`team_event(action=request)` 的核查者必须是另一成员。

`trace` 返回流摘要与引用 ID，`action` 可省略并接受 `query/search/read/view/list`，不传 `query` 时读取最近记录；`kinds` 支持 `task/item/event/chat/message/agent`。事项和任务正文用 `team_task get`、`team_event get` 读取。`team_task` 和 `team_event` 接受 `read→get`、`search→list`、`edit→update` 别名。`team_event` 的 `status` 仅用于 `list` 筛选，可省略；允许 `proposed`、`working`、`review_pending`、`done`、`rejected`。未知状态或写操作携带 `status` 时返回 `arguments`，不会把无效筛选当作空结果。`team_event(action=request)` 唤醒核查者，`team_event(action=decide)` 唤醒申请人。

当前验证入口见 [README](../README.md#验收)；旧 CLI `accept --stage` 已退役。

# 已退役的 P1–P8 API（历史归档）

以下旧三段握手、旧任务控制台及 CLI 参数仅记录切流前的行为，不是兼容接口，也不用于部署或验收。现役 API 以上面的 V2 原语为准；仍可运行的 `maintenance cutover-audit` 见对应小节。

统一CLI：在工程根 `~/Documents/TeamHarness` 执行 `node src/interfaces/cli/main.mjs`。

| 命令 | 参数与返回 |
|---|---|
| `help` | 列命令，不读取凭据、不联网 |
| `config` | `--file FILE --profile NAME`；选择命名配置，输出脱敏有效配置 |
| `agent` | `--file FILE --profile NAME --prompt TEXT [--session ID] [--db FILE]`；新建或继续独立会话，SIGINT发出取消；非ended退出非零 |
| `api` | `--method METHOD --path /api/... [--body JSON 或 --input FILE] [--file FILE] [--profile NAME] [--db FILE]` |
| `accept` | `--stage P1…P8 或 all`；确定性验收，fixture和原始报告在tmp，任何检查失败退出非零 |
| `serve` | `--port PORT --file FILE --db FILE`；仅供批准后的launcher登记命令，不手工旁路启动 |

API调用校验错误抛出带code/message的错误，CLI退出非零；HTTP handler返回400（未找到404）。执行请求成功到达不代表模型任务成功：返回中的session.status和task.status必须检查。`api`模式当前不为业务状态blocked/error自动改变进程退出码。不得只看HTTP200或CLI退出0判断交付成功。

## 配置与用户入口

`GET /api/config`返回当前profile、脱敏配置及可选profile名称/模型/工具。`POST /api/config`仅收`{"profile":"启动文件中已有名称"}`，禁止附带network/key等配置，选择持久保存在当前数据库。只影响新会话/新执行，保存会话仍用原设置。CLI每次载入启动文件允许的profiles；失效的保存名称回落该文件active，不能从数据库恢复任意端点或权限。显式`--profile`本次优先，不写保存选择。

`POST /api/sessions`可附`profile`及`allowed_tools`，后者只能收紧所选profile的工具。UI用同一路径创建普通Agent，再通过保存会话列表查看、prompt继续及带证据reconcile。启动配置和tools的编辑仍是本机非秘密JSON文件，不是网页密钥编辑器。

UI任务可填原授权items并发起A/B对等讨论；默认只传Team/read工具子集，原任务/验收和三段工具schema由harness提供。普通回复不算协议提交；有items而无Team握手时不得绕过直接运行。用户从UI发请求与CLI api使用同一Application。

## 切流前置审计

`node src/interfaces/cli/main.mjs maintenance cutover-audit --db MAIN_DB`

在 launcher 确认旧写者及子进程退出、相关库完成 checkpoint 后执行。命令只读打开默认库及目录登记的全部保存库，检查原址、设备号和 inode，并拒绝缺库、未登记库、链接及 SQLite sidecar。调度统计跨所有代次和团队，涵盖派发、运行、未核对工具和等待截止。只输出会话 ID、路径、物理身份和状态计数。

退出码 `0` 表示审计时所有库均已清退，`2` 表示调度状态阻塞，`1` 表示库路径、清单或读取校验失败。`2` 的 JSON 包含每库 `blockers` 和已到期、未来等待计数。G106 在旧进程退出后、启动下一写者之前调用相同入口。

## 数据与最小调用

以下只展示已实现接口；真实网络必须另获批准。示例用正式数据库会新增记录；隔离演练应显式 `--db tmp/manual.sqlite`。CLI每次都是同一Application逻辑。

```sh
node src/interfaces/cli/main.mjs api --method POST --path /api/tasks \
  --body '{"goal":"检查一份报告","acceptance":"对照原文给证据","owner":"A","authorized":false}'
node src/interfaces/cli/main.mjs api --path /api/tasks
```

创建任务必填goal/acceptance/owner；可选deps（任务ID数组）、priority（整数，越大越先派发）、resources（相对对象路径数组）、authorized（显式用户授权，默认false）、items（原任务稳定条目，如 `{"id":"I001","independent":true,"deps":[]}`）。用户授权不扩大启动配置的工具或工作区上限。`PATCH /api/tasks/:id`只改目标/验收标准/负责人/依赖/优先级/资源；不能伪造状态、授权或证据。已有互审或执行会话后只允许改owner/priority；新目标须新任务，不沿用旧上下文或旧同意。resources词法归一、去重，`.`与全部子路径排他；不宣称能识别硬链接、大小写或其他文件系统别名。

任务 `POST /api/tasks/:id/run`：单Agent传 `{}`；原生Team任务须传 `{"item_id":"I001"}`，仅运行已同意、独立且依赖就绪部分。模型结束只进入review；部分交付记录itemResults，不把整个任务误标完成。`GET /api/ready`按优先级/FIFO列可派发项。

仍有未决时仅independent:true的已同意项可先做；全部收敛后，其他原任务条目按依赖执行。条目依赖不能只执行结束，必须独立验收通过且版本/依赖仍有效。

逐项 `POST /api/tasks/:id/items/:item/accept`传 `{"reviewer":"B","evidence":"实际核对步骤和结果","passed":true}`（false为驳回）。保存当次执行的条目/依赖版本及实际执行者，不能改负责人绕过自审。条目或受影响依赖修订后拒绝旧结果；共识不替代真实证据。

显式返工 `POST /api/tasks/:id/items/:item/rework`传 `{"reason":"核对结果与返工原因"}`；旧交付归itemHistory，受影响下游失效，不自动重放。只有全部原授权条目都已收敛、交付并独立验收当前版本，才汇入任务review；再调用任务accept进行独立总验收。未决、未完成或待核对项不能靠总提交绕过。原任务范围变化须新任务，不沿用旧同意。

控制 `POST /api/tasks/:id/control`：`{"action":"pause"}`、resume/cancel/rework；`DELETE`拒绝运行项。pause_requested/cancel_requested是受理，不等于停止；paused/cancelled才是执行循环已到停止点，未知副作用另须核对。取消不撤销已发生写入。

提交 `POST /api/tasks/:id/submit`：`{"result":"产物说明","evidence":["实际输出或检查入口"]}`。验收 `POST /api/tasks/:id/accept`：`{"reviewer":"B","evidence":"实际独立核对步骤和结果","passed":true}`；独立者不能等于owner，空证据拒绝。记录文字证据不等于代码能辨别事实真伪；用户仍须实际验证，不能靠agree或随意写一句话宣称事实已证实。

会话 `POST /api/sessions`：`{}`或 `{"instructions":["PROJECT.md","MEMORY.md"],"confirmed_memory":true}`；MEMORY须用户确认。`POST /api/sessions/:id/prompt`传 `{"prompt":"..."}`。GET读取消息、工具结果、事件及脱敏配置。控制同样用action；未知写入通过 `POST /api/sessions/:id/reconcile`提交实际核对证据。先确认旧进程/工具已停止；不自动重放未确认操作。

若旧执行进程已退出、但无pendingTools仍遗留running状态，reconcile也须非空实际证据并确认PID已退出；关联任务改为blocked，再由用户resume/run，不自动调用模型或重放。活PID及本Runtime执行仍拒绝；PID复用等保守判断不是跨进程强身份保证。

reconcile不是无证据的control动作。记录的执行进程仍存活且状态为运行/待停止时，另一Runtime也不能将其改成已核对；重复取消仍返回未实际停止。PID检查是保守阻挡，不证明工具副作用已撤销或子进程全部退出。

## Team原生接口

受信用户可调用 `POST /api/tasks/:id/discuss`，例如 `{"actor":"A","peer":"B","prompt":"先据原始材料核对，再提交条目","allowed_tools":["read","team.open","team.reply","team.read"]}`。allowed_tools只能收紧已有配置，每次讨论新建隔离会话。peer不继承全部凭据/工具。

原生 `team.open` 接受submission_id/payload；`team.reply`接受interaction_id/previous_version/submission_id/payload；`team.read`读前表及harness元数据。任务和actor由工具绑定；版本必须来自正式前表，不能由自由文本编造。

受信CLI/API等价接口：

- `POST /api/team/open`：task_id、actor、peer、submission_id、payload。
- `POST /api/team/:id/reply`：actor、previous_version、submission_id、payload。
- `GET /api/team/:id`：正式记录、已同意/未决、可执行项及唯一升级。

### 类型化路由与共享群聊

Team 另有一条独立于三段协议的类型化消息流 `stream`，元素为 `{seq, at, type, source, target?, text?, reason?}`。`type=chat` 表示群聊消息，`type=handoff` 表示控制权移交；`seq` 单调递增，`at` 为毫秒时间戳。它只承担进度交流与下一棒路由，不进入观点表，也不改变已同意、授权、交付或验收状态。

原生工具：

- `team.chat {text}`：发送者由 harness 绑定，`text` 为 1–4000 字符。消息写入共享流，发送者本人不回读自己的消息。
- `team.handoff {target, reason}`：`target` 只能是本 Team 另一参与者或 `user`；不能移交给自己；已交还用户时再次移交返回 `awaiting_user`。`reason` 为 1–2000 字符。

受信本机用户接口：

- `POST /api/team/:id/chat`：仅接受 `{text, target?}`。`target` 省略或为空时，若当前已交还用户则恢复 `last_agent`，否则按 `next_actor → last_agent → 首位参与者` 顺序选目标；`target="all"` 只广播、不唤醒；`target` 为参与者名时显式唤醒该参与者。用户消息同时进入共享流，并由 harness 生成一条 `user → 目标` 的移交记录。
- `GET /api/team/:id`：除正式记录外返回 `routing: {next_actor, last_agent, awaiting_user, suspended_by}` 及最近 20 条 `stream`。

路由语义：

- 新建 Team 时 `next_actor` 为对方参与者，`last_agent` 为首个发言者。
- Agent 移交 `target="user"` 后 `awaiting_user=true`、`next_actor=null`、`suspended_by=发起者`；此时 `POST /api/tasks/:id/run` 直接拒绝，须由用户聊天消息恢复。
- 用户消息恢复后 `awaiting_user=false`、`next_actor=目标`、`last_agent=目标`；用户默认恢复的是交还前的 `last_agent`。
- 执行或讨论启动前，harness 按 `chatCursor` 注入该 Agent 尚未见过、且来源不是自己的最近聊天/移交消息，预装为 `user` 消息；`chatCursor` 持久在每个会话上，避免重开时重复注入旧消息。

自由聊天不能替代三段观点表、显式同意、用户授权或独立验收证据；它只用于汇报、提问、纠偏和路由。当前仅确定性注入传输与浏览器 UI 验收，未请求真实模型端点。

## 三轮后用户决定

`POST /api/team/:id/decisions` 只供受信本机用户，通过同一CLI `api --method POST --path /api/team/交互ID/decisions --input 决定.json --db 隔离库` 或控制台“用户决定”表单进入。不是原生Agent工具；没有`team.decision`，自由信息不能触发。`actor`是用户本人填写的本机身份记录，不是远程认证。

输入为`submission_id`（稳定重试ID）、`previous_version`（当前升级版本）、`actor`、`item_id`、`action`、`reason`、`evidence`；理由及据以决定的材料均必填。相同ID同内容幂等，改内容、过期版本、非未决项、已有决策项拒绝。须旧执行实际停止且无待核对工具；不通过这个入口取消执行或核销unknown。

- `accept`：接受已提出的该版本方案／风险，单独记录用户授权；不改A/B accepted、消息、三轮计数或升级证据。只有授权、独立性、依赖及实际独立验收都满足才运行／交付。事实标签仍为“未证实”，不能凭决定通过原标准。
- `revise`：要求补证、修改或缩范围，附`successor: {goal, acceptance, items}`新标准。items只能取本项及其下游的原授权编号，可省略缩范围；不能静默删去保留范围内的依赖。返回`decision.successorTaskId`，后继任务以`continuation`明确关联原任务／交互／决策／版本。外部条目依赖仍待原任务当前版本独立验收；后继不复制旧交付、证据、会话或A/B同意，须从新任务讨论、执行、逐项及总体验收。开始执行时绑定依赖会话版本；依赖返工后旧交付失效，必须显式条目返工才可重做。
- `stop`：停止此项的后续推进，并阻塞依赖它的后续；保留其它独立进展及未决。原任务保留部分状态，不伪装成完成。修改／停止使受影响旧条目交付失效。

原交互保持三轮及escalated，不开放第4轮；后继是用户明确指定、可追溯的新标准续办，不是自动重开协商。每项只记录一个最终决定；需要再次调整已续办范围时，在关联后继任务处理。用户决定记录始终保留未证实标签，后续产物核验另记在正常验收记录中。

缩范围的`continuation.waitFor`只从后继实际保留条目的原有依赖计算，排除已由后继自身承担的内部依赖。仅被移除条目需要的外部依赖不带入；保留条目的原必需外部依赖即便在请求items里省略仍保留，并须当前版本实际交付及独立验收。原任务级deps、授权及安全门保持。R7正式CLI覆盖删除下游不误挡独立项，以及保留下游／保留项本来有外部依赖时不可清账。

会话控制返回及GET快照包含`stopped/stopStatus/unknown/stopMessage/pendingTools`。任务控制有执行会话时额外返回同口径`execution`回执；UI同时呈现本次回执与持久快照。`pending`表示仍在执行或请求已受理而未停，`unknown`须先核对副作用，只有`stopped:true`且无pending/unknown才显示停止确认。刷新重新读取服务快照，不把点击取消当作停止证据。当前仅进程内API及静态DOM控制器测试，未实走浏览器。

首条payload：

```json
{"观点表":[],"新任务信息表":[{"编号":"I001","信息":"拟议条目"}],"自由信息":"可交流"}
```

后续观点精确 `{编号,态度,观点}`，例如 `{"编号":"I001","态度":"disagree","观点":"原文第2行不支持该结论，请补原文或修正"}`。必须覆盖前表全部ID且唯一；新表稳定编号，省略只是提议删除。合法答复计有效轮；同一submission_id相同内容重试不重复计轮，内容不同拒绝。最多3轮，不因换角色/改版/重开重置。原生工具是校验入口，不把模型prompt当保障。

删除确认采用`team.reply`／对应API外层可选`deletion_confirmations:["I001"]`；三段payload不增字段。省略编号只提议删除，继续省略、旧内容agree或自由信息都不算确认。另一参与者须明确确认harness返回的pending_deletions；未知／重复确认ID拒绝，不消耗轮次。原有争议删除仍保留scope_changed供用户决定范围，不能借删争议项绕过三轮升级。该最小接口已实现，尚待独立审查确认范围。

主要错误码：structure、opinion_ids（缺失/外来ID和预期实际数）、duplicate_id、attitude、stale_version、retired_id、identity、idempotency、round_limit、permission、not_agreed、dependency、session_busy、reconcile、network_denied、missing_key、http_401。非法Team消息不入正式记录、不推进有效轮。

实际模型循环内的原生Team工具拒绝会返回原因：仅harness验证身份的原生工具，schema/明确可修复协议错误允许每工具最多2次返修；仍受max_turns与三轮上限约束。同工具成功才清待修复错误，未修复不能用普通final结束。权限、unknown或不可恢复错误仍停止；不能通过工具名或自由文本自称可恢复。直接API拒绝退出非零、再提交与此模型循环恢复是两条分别验收的路径。

exec当前仍仅固定无副作用命令；POSIX runner等待进程组结束再回报停止，未确认停止则unknown保留待核对。测试覆盖父子进程取消/超时及回执后延迟副作用未发生；没有放开任意shell、没有OS沙箱，主动脱离进程组后代与Windows未验证。

## 脱敏边界

CLI／API成功和错误回显、HTTP handler以及新SQLite记录递归过滤已知Bearer和`sk-`样式；工具源文件不改写。这里只防已知格式，不保证识别任意无标记秘密；不要输入真实凭据。旧数据库不自动迁移清洗，发现泄漏须单独处理，不能把新记录检查说成历史全库安全。当前仅以合成哨兵核对，不读取真实key。
