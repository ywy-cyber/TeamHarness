# 实施验收摘要

## 2026-12-15 · 工具失败语义与宿主并发

- 复现：Qianyin 的 `du -sh` 家目录占满 5 秒执行上限，宿主串行阻塞导致 Fuhua 每轮提示词请求超时，被记成 `tool_permission`，成员状态变 `error`。
- 修复后：`exec` 启动即挂槽位，主循环轮询收尾；提示词超时为 30 秒且码为 `tool_timeout`；命令超时、执行失败、权限拒绝作为工具结果回传，成员可在同一轮换办法；仅在本轮结束后回 `idle`。Pi 注入传输回归验证了下一次模型请求；结果不明时不继续，`error` 只留给结局不可判定、需重启的情况。
- 离线回归：team-runtime-host 41/41、r5-sealed-api 19/19、Node 5/5、TypeScript 通过。真实并发（两个成员同时跑慢命令）待部署后验收。

## 2026-12-15 · Skills / Goal 离线回归

- macOS：导出 `TMPDIR="$(realpath "$TMPDIR")"` 避免已有路径断言的 `/var` 与 `/private/var` 差异。各 crate 执行 `cargo test --offline --locked -- --test-threads=1`：agent-library-schema 11、team-runtime-host 41、r5-sealed-api 19，通过。含目录链接、成员授权收窄、多行事务回滚、接力共识、暂停恢复、阻塞和上限。
- `node --test tests/{chat-exec,chat-skills,v9-goal-web}.test.mjs`：5 项通过，含前端模拟回执、任务号补全和 React 任务卡片离线渲染。Web TypeScript 与相关文件 ESLint 通过。
- 未重启正式服务，未做浏览器和真实模型端到端验收。进度写入会话库，不保证异常退出时自动恢复未核对派发。

## Rust 候选：权限三档、提示词分层、写工具与切流准备（2026-12-10）

口径：新功能只写进 Rust 候选，现役 Node 冻结作旧契约参照；验收按 R0–R6 阶段门统一判，存量目标只抽查。阶段门条文见 `docs/rust-cutover-gates.md`，基线见 `docs/rust-baseline.md`。

- **P2 提示词分层**：配置顶层 `harness_system_prompt`（system 注入，profile/项目层覆盖被 `permission` 拒），实测 5/5。
- **P3 权限三档**：单一实现 `src/prototypes/permission-policy`（`Mode`/`parse_patch`/`granted_tools`/`available_modes`/`exec_allowed`），三处平行点改为引用；`permission-policy` 10 passed、`team-runtime-host` 24 passed、`tests/p3-permission-tiers.mjs` PASS。59431 真机 HTTP：三档真枚举、可逆切换、别名落规范名、非法档位显式拒绝。**approval policy 未实现**（无审批通道），exec 仍是白名单；`full-access` 默认被操作员闸门关闭（`operator_not_enabled`）。
- **P4 agent 仓库 schema**：`teamharness-agent-library` crate（`parse_draft`/`parse_model`/`validate_credential_ref`/`project`/`sort_records`），11 passed；旧 `{profile,prompt}` 读时投影为新形状；版本排序 `[9,10]`；同版本改内容拒绝覆盖；明文凭据被拒。
- **P1 旧 API 书面退役**：33 处差异归并为未接路由 26 / 错误体 4 / 空体 3，旧路由统一 410 `{error:"retired"}`（52 条登记入口），未知路径仍 404，`node tests` 与 `cargo test` 均过；真机随机端口复验 410/404/200 三类。
- **P5 会话 config 与注入**：键 `conversation-config:<session>`（`agents` + `workspace_prompt`），会话 config 权威、`ledger_roster` 投影；workspace 提示词改 **user** 注入，顺序 `system → user[workspace] → user[personal] → 派发`，每请求幂等重建（本工程无压缩，超预算报 `context_limit`）。`tests/p5-session-config.test.mjs` 抓到 10 个真实出站请求，两轮各恰好一对前缀；越界文件名、符号链接逃逸、文件缺失均显式拒绝且零出站。
- **P6 前端**（只追加按钮与弹窗，未动布局）：双契约权限面板、左上「Agents 管理」、右侧「会话管理」；`GET/PATCH …/config`、`settings` 补 `writable/availability/active_tools`。真实浏览器双端口验收：59431 显示三档与 `SCOPE.md · 可读取 · 159 字符`，8765 走旧契约降级、无报错。
- **P7 写工具与自我反省**：三档行为矩阵（根内/根外/解释器）、审计表 `audit_event`（含拒绝）、`workspace_prompt_version` 版本化与回滚、`self_review` 工具。真实模型在 59431 跑通：A/B 各提交反省 → 审计 `allowed` → `SCOPE.md`/`notes.md` v1 → 界面可见新内容。`bash -c` 仅 `full-access` 放行，13 类包装器绕行递归解析后拒。
- **运行轨迹（runtime_trace）迁移**：`team-runtime-host/src/trace.rs` 补写入（七类行、因果链、错误码映射、脱敏），`cargo test team-runtime-host` 27 passed，`tests/runtime-trace-rust.test.mjs` 通过（库行/HTTP 投影/脱敏/重开四段）；59431 真实模型一轮产出 16 行并被浏览器「运行轨迹」页签正确渲染。已知差异：不回填历史轨迹、`run_failed` 不带 `tool_name`。
- **P8 切流准备**：`sqlite3 .backup` 一致备份（实测 `cp` 热库得到 0 表空库而 `integrity_check` 仍 ok）；Rust 写过的副本 Node 能原址复开；影子差异 17 处全部为已登记项、0 未登记（含 `/state` 的 `direct/reply` 回归 `tests/r5-state-message-visibility.test.mjs`）。runbook 见 `docs/rust-cutover-runbook.md`。

**全量 Node 基线**：`accept --stage all` 146/146 通过（`tmp/accept-TCqz9X`），组数较 147 少 1 是删除 legacy-web 时同步移除其 P7 断言。

**未做/未验证**：切流未执行（待裁定正式 profile 配置、Rust 首启建表算非零写、`agent.mjs` 解冻三项）；`pending/claimed/needs_check` 回退形态只在合成库验证；真实模型未在 `full-access` 下跑 `bash -c`；`runtime_trace` 写入未迁；provider/Pi 仍由 Node worker 承载；多用户并发、性能、Windows 未验。

下列历史记录保留验收时的路径。当前 CLI 为 `node src/interfaces/cli/main.mjs`，工作台构建命令为 `pnpm --dir src/interfaces/web build`。

## 会话权限入口与工具边界

独立离线复验：P2 6/6（`tmp/accept-cdy29L/report.json`），会话 8/8（`tmp/accept-itLnmE/report.json`），提交后全量 143/143（`tmp/accept-O0V1lq/report.json`）。隔离用例验证会话隔离、撤权、过期覆盖过滤、新目录工具未暴露且不可执行，以及旧预设 `read` 仍可运行。未验证旧 `read` 可抵抗并发目录替换；新增目录能力以不可用收口。

前端生产构建通过且 `src/interfaces/web/out/index.html` 非空。源码核对 `/permission`、无效目标及帮助在聊天发送前被拦截；未做浏览器交互复验，未请求真实模型，未重启 `8765`。

## 聊天预装与定向打断

离线全量 141/141，覆盖普通广播唤醒空闲成员、重复点名只打断一次、忙碌成员预装后不重复开跑，以及 `@all` 打断。前端构建通过；Chrome 打开本地工作台，输入 `@` 后点选「全体 Agent」，草稿补全为 `@all `。未发送浏览器消息、未调用真实模型、未重启服务。

## 用户发言渠道与异步点对点

全量 138/138，报告 `tmp/accept-eIUn4i/report.json`。覆盖问候走显式发言、裸正文保留在内部、点对点发送不中断及忙碌收件人的顺序预装。前端构建通过。`8765` 已切换，Chrome 验证聊天页加载和交还控制权状态展示。模型回归使用注入传输。

## 用户任务原语与问候

会话专项 7/7、广播专项 9/9、全量 137/137。回归覆盖旧工具配置与覆盖、伪造 Agent 调用、用户命令、中英文单成员应答、裸回复提醒和提前停止纠正。验收使用隔离 SQLite 与注入传输。报告为 `tmp/accept-AV1hla/report.json`、`tmp/accept-ZglDgo/report.json` 和 `tmp/accept-1ztwii/report.json`。

## 会话广播与 Pi 边界

复核修正后，广播专项通过 6/6，全量通过 127/127。新增覆盖队友会话过滤与用户访问、相同毫秒的预装顺序，以及同一模型轮的正文与成功 `stop_working`。报告为 `tmp/accept-eBJpeD/report.json` 和 `tmp/accept-1Yn5Kr/report.json`。

`accept --stage session-broadcast` 通过 3/3。报告为 `tmp/accept-JlDRyv/report.json`。双连接观察全 roster 和派发意图已提交，双成员屏障在任一模型返回前都到达。注入最后一个派发写入失败验证整事务回滚。Pi 注入传输覆盖忙锁重试、广播身份、发送者排除、正式回复可见性、工作区说明和工具停止。

全量 `accept --stage all` 通过 124/124，报告为 `tmp/accept-8b8hw0/report.json`。静态检查支持切换前后的入口与配置配对，正式数据库必须保留 `backend/data/harness.sqlite`。验收使用隔离 SQLite 和注入传输。源码交接时 8765 仍由旧入口进程提供，后续切换由启动负责人另行验收。

- 应用层改动位于 `src/application/agent.mjs`、`api.mjs`、`conversations.mjs`、`ledger-tools.mjs`、`runtime.mjs`、`team-runtime.mjs`、`team-service.mjs`。
- 持久化和说明加载改动位于 `src/infrastructure/ledger.mjs`、`project-instructions.mjs`、`sqlite-dispatch.mjs`。CLI 和授权配置改动位于 `src/interfaces/cli/main.mjs`、`configs/teamharness.json`。
- 验收改动位于 `tests/accept.mjs`、`cancel-generation.mjs`、`conversations.mjs`、`session-broadcast.mjs`、`static.mjs`、`v2.mjs`。

## 第二阶段持久化团队派发

团队派发按会话及代次保存在 SQLite。服务启动恢复当前代次的未认领项，已退出进程持有的认领进入待核对。硬停止废弃旧代次的未完成项。适用的 `/new_task` 派发意图与业务写入和回执同事务提交。

`accept --stage dispatch-recovery` 通过 3 组。覆盖两会话与默认历史的重开恢复、已退出进程的认领不重放、活认领跨连接保留、同键重试、意图写入失败回滚和硬停止。全量 `accept --stage all` 通过 121 组，报告 `tmp/accept-iI4LxD/report.json`。测试使用隔离 SQLite 和注入传输，正式服务未重启。

状态：**V1–V9 已执行本机离线验收，待独立复验**。当前用户路径是聊天原语与 V2 数据层；旧 P1–P8 保留为历史兼容与回归。本页是正式结果摘要；一次性 fixture、SQLite 测试库和原始报告在 `tmp/accept-*`，不是正式业务数据。

## 第二阶段硬停止

普通用户消息、聊天 `/stop` 和现有 `POST …/stop` 都推进当前会话的 SQLite 运行代次。回归让旧供应商请求忽略取消并迟到返回，确认旧回合无法广播正式回复、提交团队工具变更、派发队友或覆盖替代回合的状态和上下文游标。测试也覆盖两个 SQLite 连接共享同一代次。

停止之前已提交的事项、消息及其他副作用会保留。已经开始的外部操作如果无法确认结果，按未知副作用处理，需要核对。进程内取消信号只发送给本实例持有的执行器，其他连接靠持久化代次拦截迟到提交。

实现者与独立复核的 `accept --stage cancel-generation` 均通过 3 组。接通 `/stop` 的命令补全和帮助后，全量回归通过 115 组。独立专项和最终全量报告为 `tmp/accept-dDIJHs/report.json`、`tmp/accept-rwa4st/report.json`，使用隔离 SQLite 和确定性传输。

前端构建通过，正式 8765 已更新。`browser-use` 在空闲会话从聊天框提交 `/stop`，确认「已提交硬停止」回显。运行中迟到结果的拦截由确定性专项验证。付费请求次数为零。

## 第一阶段运行轨迹

正式 CLI 专项 `accept --stage trace` 通过 3 组，全量 `accept --stage all` 通过 112 组。覆盖会话隔离、因果 ID、最近一页与游标续读、HTTP 查询参数转发、历史回填和重开、错误分类和敏感字段过滤。报告见 `tmp/accept-VWXCr8/report.json` 和 `tmp/accept-aRfQM2/report.json`。专项使用注入传输和隔离数据库，HTTP 测试在进程内执行。

`pnpm --dir frontend/web build` 通过。确认现有会话均空闲后，通过 `project-launcher` 更新本机 8765。使用 `browser-use` 刷新「讲笑话」所在会话，打开右栏「运行轨迹」，展开 DeepSeek-B 的失败记录，核实 `malformed_tool_arguments`、运行 ID 和步骤 ID。浏览器验收使用历史记录，未发起模型调用。

## T-0001 运行错误

持久化运行记录确认三次失败。DeepSeek-A 的 `view` 把 `default` 当作 Agent 名，返回 `not_found`。DeepSeek-B 分别遇到工具参数 JSON 无法解析和模型 `finish_reason=length`。原始非法参数未保存，确切格式问题无法回溯。

Agent `view` 现在返回检索结果和可选的 `missing_sessions`。非法或截断的工具调用整批拒绝。新失败记录会附带任务、事项和运行 ID（有对应 ID 时）。正式 CLI 的 P1 为 10/10，V8 为 5/5，全量为 109/109。重启前确认四个会话均空闲，重启后用 `browser-use` 确认原会话和任务可读。诊断与验收期间未重放用户任务，付费模型请求为零。

## 成员查询与命令帮助

正式 CLI 专项 `accept --stage V9` 通过 11 组，报告 `tmp/accept-ncfaQS/report.json`。全量 `accept --stage all` 通过 107 组，报告 `tmp/accept-bCLQEc/report.json`。验证名单随成员增删更新、帮助涵盖全部原语、两条查询均写入系统流且保持运行状态和消息上下文。验收使用隔离测试库与确定性传输。

## 正式模型预设

通过正式 CLI 在隔离库 `tmp/baizhi-smoke-4XCqn5/` 创建 `DeepSeek-A` 会话并发送普通聊天。百智云 `deepseek-flash` 返回正式广播 `BAIZHI_OK`，Agent 回到空闲。

`project-launcher` 重启正式服务后，用 `browser-use` 打开 8765 的新建会话面板。`DeepSeek-A` 和 `DeepSeek-B` 均可选，状态为 `ready`，各有 11 个团队工具。新建单成员会话 [验收 · 百智云浏览器](http://127.0.0.1:8765/?session=ba745b17-a614-4c1c-a3f8-33e379d93cbe)，从正常聊天输入框点发送。界面先显示运行中，随后显示 `DeepSeek-A` 的正式回复 `BAIZHI_BROWSER_OK`，状态 API 确认消息类别为 `speech`、运行列表回到空。测试消息保存在该验收会话。

合并模型预设与斜杠菜单后，`accept --stage all` 通过 106 组，报告 `tmp/accept-2vS5m2/report.json`。

## 团队会话验收

`accept --stage conversations` 通过 3 组，报告 `tmp/accept-DMn53s/report.json`。`accept --stage all` 通过 105 组，报告 `tmp/accept-LRwBaY/report.json`。覆盖创建时仅初始化名单、重开、默认 API 兼容、聊天与工作记录隔离、按预设继承运行设置、并行运行的硬停止隔离。运行测试使用确定性注入传输。

前端生产构建通过。在本机 `8765` 使用 `browser-use` 选择 A、B 创建空白会话，切换默认历史与新会话。服务经 `project-launcher` 重启后刷新页面，恢复该会话及 A、B 名单。消息、任务、事项、排队和运行均为 0。模型请求为零。

## 当前结论：V1–V9 + P 回归

2026-12-08 最新统一入口（在工程根 `~/Documents/TeamHarness` 执行）：

```sh
node frontend/cli.mjs accept --stage all
```

结果：**102 组通过、0 失败、退出 0**，报告 `tmp/accept-8No8Rr/report.json`（工程迁到 `~/Documents/TeamHarness`、启动配置内置后复跑）。`all` 现在同时包含 V1–V9 与既有 P1–P8 确定性回归。V9 单独复跑 **10/0**，报告 `tmp/accept-ZB1zOO/report.json`。验收使用确定性注入传输，不请求真实端点，不启动模型网络。

### V1–V9 覆盖

| 阶段 | 覆盖 |
|---|---|
| V1 | 任务/事项/计划创建与解耦；中文全文检索与 2 字回退；索引重建；消息挂载；版本与分页 |
| V2 | 无授权不能建/结任务；授权一次性、过期、类型、目标校验；原生工具受授权约束 |
| V3 | 点对点投递与隐私广播；预装上下文与游标；回复回原发送者；工具幂等与越权拒绝 |
| V4 | 正式回复全文广播；纯工具轮不播；重复正文去重；长回复不截断且提示简洁 |
| V5 | 用户硬停止立即中断；孤儿会话补停；用户广播插到上下文末尾并唤醒 |
| V6 | 十轮自由讨论不设握手/升级；不要求观点表完整；任意对等方向可发起 |
| V7 | 事项申请、驳回、改派、通过；禁止自审；原生工具完成一次申请与核查；申请唤醒核查者、裁决唤醒申请人 |
| V8 | `stop_working` 等待与点对点唤醒；`view` 检索并附加 Agent 会话；`view` 的 action 省略/别名与 kinds 分组；20k 截断 |
| V9 | 原语解析与错误边界；`/new_task` 创建/分配/授权消费/广播；无 `@` 默认全员；未知 Agent 拒绝（命令与 Agent 工具两条通路）；`team_task`/`team_event` 的 read/search 别名；团队运行缺原生工具授权快速失败；`/add_agent`/`/remove_agent`；最后一名不可移除；事项挂载/独立与任务解耦；`/satisfy_task`；`/list_agent` 和 `/help` 系统回显与运行隔离 |

### 真实浏览器用户路径

真实 Chrome，`http://127.0.0.1:8765/`，离线记录模式：

| 操作 | 结果 |
|---|---|
| `/add_agent @D` | 3 Agents → 4 Agents；流中出现“用户把 D 加入队伍” |
| `/new_task 原语闭环验收 \| 验证 ... 与 @分配 \| ... @A @B` | 生成 `T-0002`；正文 `@分配` 未被误判；负责人 A、参与者 A/B |
| `/event 原语事项 \| ... @B --task T-0002` | 生成 `E-0002`，挂载 `T-0002`，执行者 B，状态待开始 |
| `/satisfy_task T-0002 浏览器原语链验收通过` | `T-0002` 已结项；`E-0002` 仍待开始 |
| `/remove_agent @D` | 回到 3 Agents |
| `/help` | 帮助写入工作交互流 |
| 右侧检索“原语事项” | 命中 `event_created E-0002` 与用户消息 `M-0005` |

浏览器首次操作发现真实缺陷：正文中的 `@分配` 被当成 Agent 目标。已改为只解析命令结尾连续 `@提及`，正文 `@` 保留；V9 增加“正文 @ 不误判”回归。Agent 侧 `team_task`/`team_event`/`send_message_to_team_member` 也补了成员表校验，非成员返回 `targets` 错误并新增回归。最新 V9 9/0、`all` 100/0。

### 真实模型尝试（baizhi / deepseek-flash）

使用 `https://ai-api-gateway.app.baizhi.cloud/api/openai/` 与 `deepseek-flash`，以 A/B 双 Agent 跑通真实协作（C 旁观）：

| 环节 | 实测结果 |
|---|---|
| A 出计划 | A 用 `team_event create` 建 `E-0001`，用 `send_message_to_team_member` 点对点请 B 审查 |
| B 审查 | B 用 `reply_message` 回复“同意 + 风险”，正式回复全文广播 |
| 双向核查 | A 发起 `R-0001`（核查者 B）通过；B 建 `E-0002` 并发起 `R-0002`（核查者 A）通过；无自审 |
| 用户结项 | `/satisfy_task T-0001` 后任务 done；`E-0001`(rev4)、`E-0002`(rev3) 均 done，事项与任务解耦 |
| 会话状态 | 12 个会话全部 `ended`，无 `tool_error`/`turn_limit`；证据 `tmp/real-20261208/result-tools4.json` |
| 浏览器真实模型 | 同一配置经 `http://127.0.0.1:8765/` 跑通：`/new_task ... @A @B` → A 建 E-0001/E-0002、点对点请 B → B 逐条审查 → A 发起 R-0001 → B 裁决通过 → 用户 `/satisfy_task T-0001`；7 个会话全部 `ended`；证据 `tmp/real-20261208/http.sqlite` |

真实尝试暴露并修复五类问题：①`view` 只认 `action=query`，模型连续用 `search/read` 被拒；改为 action 可省略并接受别名。②`kinds` 只认原始流类型（`event_created` 等），模型传 `item/chat` 得到空结果；增加分组别名。③`satisfy_item`/`review_item` 只写流不唤醒对方，复核会停在等待态；改为派发核查者/申请人。④团队运行未授予原生工具时，模型会把工具调用写成正文（XML/DSML）；改为开跑前 `tools_not_granted` 快速失败。⑤`team_task`/`team_event` 的 `update` 静默忽略 `status`，A/B 反复尝试把计划置 done 只增加 revision；改为显式返回 `arguments`，状态只走结项/核查流程。

调参记录：首次全员广播 + `max_turns=8` 出现 3 个 `turn_limit`（工作已完成但状态为 error）；提高到 12 并把第二轮定向到 A/B 后复跑，12 个会话全部正常结束。单次运行约 5 分钟。

### 边界与遗留

- 真实 provider 已在进程内 `Application` 与浏览器/HTTP 服务两处验证（baizhi + deepseek-flash）；浏览器验证后服务已恢复离线配置。
- 未验多用户并发、长时间运行、模型事实正确性；Agent 消息中的 revision/seq 等细节仍可能写错，须以数据层实际记录为准。
- 浏览器验收在正式库留下 `T-0001`/`T-0002` 与 `E-0001`/`E-0002` 作为证据记录，未擅自删除正式数据。
- 旧 P1–P8 三段握手与旧任务控制台不是当前用户路径；其测试仍保留在 `all` 中作兼容回归。

## 历史 P1–P8 摘要（保留）

## 本次会话 C：用户可用界面浏览器验收

**已执行限定验收，整体仍未通过。** 老板要求“用户可用版本”，不再只看验收台。前端已从以 JSON 核对为主的四面板，重做为任务优先的控制台：左侧任务栈（状态筛选、搜索、新建）、主区任务说明与操作、团队互审和逐项决定、常驻团队群聊、配置与诊断抽屉。原始记录仍可展开，但不再是主界面。

| 正式入口 | 实测结果 | 原始报告／证据 |
|---|---|---|
| `accept --stage P7` | 16/0，退出 0；新增“未授权不显示执行、轮询不重绘未变列表”回归 | `tmp/accept-Kp9dkO/report.json` |
| `accept --stage all` | 58/0，退出 0 | `tmp/accept-GxHDQn/report.json` |
| 真实 Chrome 用户路径 | 新建、选中、改优先级、执行阻塞、取消、两步删除、团队互审、用户决定、群聊、交还/恢复、筛选搜索、诊断抽屉均实测；页面无 JS 错误 | `tmp/ui-user-acceptance-20261208/`（`README.md`、`snapshot.txt`、`team-view.json`、API 快照） |

浏览器验收中发现并修复三个真实可用性问题：① 未授权任务仍显示“执行”，点击后只报“非当前可派发项”；现改为显式提示“尚未授权执行；请新建任务时勾选授权”并隐藏执行按钮。② 任务列表每 2 秒整块重绘，造成点击目标失效和闪烁；现按任务签名判断，数据未变不重绘。③ 焦点停在聊天按钮上时，刷新被整页跳过，导致“已交还用户”不显示；现仅在用户正在输入 `INPUT/TEXTAREA/SELECT` 时暂停刷新。

边界：未请求真实模型端点；授权任务执行后的 `network_denied` 是默认禁网配置的真实结果。验收用 Team 由本机受信接口预置，用于验证用户侧界面；真实模型自发互审质量、390px 窄屏实机仍未验证。

## 本次会话 B：类型化路由与共享群聊（P6/P7）

**已执行限定验收，整体仍未通过。** 按老板本轮要求实现 `HandoffMessage` 与 `HandoffTermination` 的 harness 原生版本：Team 增加 `stream`、`team.chat`、`team.handoff`、`routing`；用户可从控制台消息框发布需求并恢复最后一棒；其他 Agent 下次运行以预装 `user` 消息收到共享聊天，发送者不回读自己的消息。自由聊天不替代三段观点表、同意、授权或独立验收。

| 正式入口 | 实测结果 | 原始报告／证据 |
|---|---|---|
| `accept --stage P6` | 21/0，退出 0；含群聊/移交/交还用户/用户恢复、自动路由优先 `next_actor`、原生工具非法目标、预装上下文排除本人、用户群聊 API 及控制台静态面板 | `tmp/accept-CNToN5/report.json` |
| `accept --stage all` | 57/0，退出 0 | `tmp/accept-06FCO7/report.json` |
| 真实浏览器 UI | Team 由 A 交还用户后页面显示“已交还用户（由 A 发起）”；用户发送“按方案一继续，但先补证据”后出现 `#2 群聊 user`、`#3 移交 user → A`，meta 变为“下一棒：A” | `tmp/chat-routing-ui-20261208/`（`README.md`、`ui-state.json`、`api-team.json`、`api-task.json`） |

本轮修复了两个实际缺口：① `GET /api/team/:id` 未把内部 camelCase 路由映射为前端所需 `awaiting_user`，已加 P6 断言；② 控制台“自动”写的是“交还中→最后一棒；否则下一棒”，但 `userChat` 省略 target 时忽略 `next_actor`，已改为 `next_actor → last_agent → 首位参与者` 的优先级，并补“新建 Team 后自动移交到 B”回归。修复后重启服务，P6 与 all 均重跑通过。浏览器验收使用临时任务 `81e22bb0-5de1-4249-bec8-883a357e2dcb`／Team `964dc193-cb30-46e9-96f9-37f83ce3d73b`，完成后经正式 CLI 删除该任务，保留既有无关任务 `UI验收-20261207-A`。

运行中服务另做一次自动路由补验：新建 Team（A/B）后，用户省略 target 发送“自动路由校验”，API 返回 `next_actor=B`、`handoff.target=B`；随后经正式接口删除该临时任务。该检查只验证本机 HTTP 路由，不触发模型。

边界：以上为确定性注入传输、进程内 API 与真实 Chrome 静态页面操作，未请求真实模型端点，未验证真实模型下的自发群聊/移交质量、跨进程并发聊天或多用户身份。聊天内容仍是自由文本，不能作为事实证据；事实结论须按原验收流程实际核对。

## 本次会话 A：本机启动及浏览器基本操作

**已执行限定验收，整体仍未通过。** 用户明确批准本机界面验收，并仅在本次会话免除同类逐项批准。复用已登记的本工程配置和唯一桌面按钮，经官方 launcher 单工程 install 幂等核验、桌面按钮两次重启及并发 start 检查。启动执行者为 `launcher-accept-20261207`；主控未参与该实施，独立核对其证据、launcher 当前状态及真实 Chrome 操作。审查助手遇网关 502 后退出，不能把其派出状态算作完成。

| 项目 | 实测结果 |
|---|---|
| 正式地址与启动映射 | `http://127.0.0.1:8765/`；工程内 `doc_project_startup/projects.json`（launcher workspace 为工程根）；唯一桌面按钮 `~/Desktop/start_projects/TeamHarness.command` |
| 重启与单实例 | 两次实际打开桌面按钮，PID `22720 → 24052 → 24156`，旧进程均退出；并发 start 仍为单实例；主控另查 launcher 返回 `ready:true`、`pids:[24156]` |
| 模型边界 | 脱敏配置为 `https://example.invalid/v1`、`proposed-model`、`network:false`、`tools:[]`；没有可用真实模型配置，没有发出模型请求 |
| 浏览器任务基本操作 | 新建测试任务 `68ef3b4d-48f3-4c87-9d96-7b9dfab195a8`，修改优先级 `7 → 9`，刷新后仍保留；详情正确呈现负责人和验收标准 |
| 错误与停止回显 | 点击执行后任务为阻塞，执行状态明确为 `network_denied`；结果及证据为空，显示已确认停止、待核对工具 0 项，没有误报完成 |
| 控制与跨入口核对 | 页面依次暂停→恢复排队→取消，显示已暂停→待办→已取消；正式 CLI `api --path /api/tasks/<id>` 返回同一 ID、`priority:9`、`status:cancelled` |
| 测试任务清理 | 经页面删除本轮新建测试任务，详情显示“任务已删除。”，任务列表不再出现；执行会话及审计记录保留供核对，不清理其他数据 |

原始启动证据：`tmp/launcher-accept-20261207/report.json` 和同目录 `README.md`。主控浏览器执行错误及停止状态原始快照：`tmp/launcher-accept-20261207/ui-main-snapshot.txt`。正式命令为 `python3 <project-launcher>/launcher.py status TeamHarness`、`node frontend/cli.mjs api --path /api/tasks/<id>`；CLI 核对发生在删除之前。

本轮未改实现或测试，也未重复全量回归。上一轮 E13 的两次独立 **52/0** 属于既有确定性测试证据。真实模型、原生 Team 模型间协作、浏览器完整提交/独立验收/产物链、运行中真实工具的控制及390px窄屏仍未验证。G09已提交，冻结检验名单尚未收齐，不称黑板目标已完成。下方各轮记录为历史证据，其“未批准/未启动/待复验”描述不代替本节当前状态。

## G08 R7首次返修：缩范围实际依赖（待独立复验）

Arendt两次all 49/0之外，另经正式CLI发现R7：原I002独立无依赖、I003依赖I002/I004；用户后继只保留I002，仍错误等待仅属已移除I003的I004。已读bk challenge并原目标rework→claim，本人正式CLI只读原库确认`waitFor:[I004]`、ready为空。原证据`tmp/reviewer-g08-scope-7ng5s5to/evidence.json`及scope.sqlite保留，未迁移或改写原反例库；原49绿不关闭该反例。

生产根修复仅`team.mjs`三行：按successor实际保留ID筛原任务条目，再取这些条目的原deps中不由后继自身承担的外部依赖。没有清空所有deps，仍保留原必需外部依赖、授权、原任务级依赖、独立验收与版本失效安全门。runtime、tasks、UI、accept注册及Hooke测试本轮未改。

既有`tests/user-decisions.mjs`新增3个正式CLI回归，已由原统一accept注册：①缩去I003后I002可派发且不等I004；②保留I003则仍等I004；③I002本来依赖I004时，请求中省略也不清除必要等待。后两项核对交付但未独立验收仍阻塞、自审拒绝、C实际证据独立验收后才派发。管理步骤用正式CLI、I004交付用进程内注入传输；最后CLI派发走真实禁网报错，以确认已通过派发门，不伪装成真实provider完成。每例保留`scope-deps-*/scope-evidence.json`完整输入／返回。

| 正式入口 | 实施者实测 | 原始报告 |
|---|---|---|
| `accept --stage P7`，修前新增回归 | 14/1，退出1；唯一失败为R7 | `tmp/accept-FVAKts/report.json` |
| `accept --stage P7`，修后 | 15/0，退出0 | `tmp/accept-cUM5F4/report.json` |
| `accept --stage all`，修后 | 52/0，退出0；含全部既有回归及新增3项 | `tmp/accept-1JqvrG/report.json` |

测试搭建中曾先暂停已结束会话，导致验收前会话不再ended；已改为先验收、再暂停排队的既有合法流程，原报告`accept-aE1SEH`保留，不把该fixture错误与R7混算。冻结SHA-256：team=`e66a7bb402cb196b0d420e664d7e53b1918bc46dde557fcb5a4253b357f7cf29`；user-decisions=`eb9e5d651d0b10f24df03948b1231fa5ea1cebdb94a5f90616e111d18f40ea40`。以下G08初版及更早结果为历史证据，不能替代本轮独立复验。提交交Arendt差异+all；未自认证，真实provider／服务／浏览器／launcher仍未批准未验。

## G08 E10 F01／F02本地补齐（待独立复验）

实施者Euler（bk `e10-decisions`），只补升级后受信用户逐项决定／新标准关联复核、UI停止确认。Hooke G07已submit并明确交回team/accept/摘要锁后开始修改；保留其恢复、协议诊断测试与注册。原生工具仍只有open/reply/read；新增用户API不注册给Agent，普通文字不能授权。

用户决定记录身份来源trusted-local-user、指定版本／提案、理由、材料、稳定提交ID；accept不改A/B同意与三轮，始终保留未证实；revise以明确关联后继及新标准重新讨论／执行／独立验收，外部依赖保持等待，旧结果不继承；stop禁本项及依赖下游，其它未决不变。依赖返工后已交付的后继也不能沿用旧会话证据，须显式返工。runtime仅为F01安全点共用用户／Team条目授权及关联依赖版本检查；G07 stopState/executionAlive逻辑未改。

UI渲染控制返回的pending／unknown／stopped，并展示持久会话相同快照；任务控制返回execution子回执。字符串经textContent呈现；静态DOM实际执行app.js，未启动HTTP、桥或浏览器，不冒称真实UI验收。正式测试为独立新增tests/user-decisions.mjs、tests/control-ui.mjs，从统一accept入口运行；最终定向结果见本节后续记录，整体all交Arendt独立运行，本人不自认证。

| 入口 | 实施者实测 | 原始报告／范围 |
|---|---|---|
| `node frontend/cli.mjs accept --stage P7` | 12/0，退出0，末版 | `tmp/accept-WlImXW/report.json`；5项新决策测试＋静态DOM实际控制按钮／用户决定表单→进程内API；无真实浏览器 |
| `node frontend/cli.mjs accept --stage P6` | 13/0，退出0，中间版 | `tmp/accept-wtob79/report.json`；加入外部依赖交付版本失效回归前；末版相关新增测试已由上行P7全跑 |

曾失败报告`accept-uMRZUx`／`accept-3G5zwI`保留，分别记录fixture队列／配置包装缺陷，以及真实run被安全点proposal_changed拒绝，均未当通过。最终范围不含真实provider、HTTP、桥、launcher或浏览器验收；配置入口F03本轮不扩，原文是拟定覆盖策略，不把常见配置编辑器当新增必要需求。待Arendt统一all及独立复验后再定本目标是否通过。

## G07 本地恢复与诊断补证（待独立复验）

实施者 `harness-regression-20261207`。本轮仅新增 `tests/recovery.mjs`、`tests/protocol-diagnostics.mjs` 并接入 `tests/accept.mjs`；两项实证缺陷先在bk声明后最小修改 `runtime.mjs`、`team.mjs`。未改README、方案矩阵或HTML，未启动网络服务/HTTP/UI，未请求真实provider，未安装或读取凭据。

| 正式入口（工作区根） | 实际结果 | 报告 |
|---|---|---|
| `node frontend/cli.mjs accept --stage P4` | 7/0，退出0 | `tmp/accept-v6eHhS/report.json` |
| `node frontend/cli.mjs accept --stage P6` | 8/0，退出0；追加前表诊断前的中间版本 | `tmp/accept-HZ7BWQ/report.json` |
| `node frontend/cli.mjs accept --stage all` | 43/0，退出0；包含末版前表诊断、R6与全部既有回归 | `tmp/accept-lUDLAH/report.json` |

P4由正式 `accept --stage recovery-worker` 启动独立Node进程，在实际工具执行屏障分别于写前、生产write工具写入后但未返工具回执时SIGKILL。会话和任务经正式CLI创建；新CLI独立重开原SQLite，未手工制造running/pending数据库标记。两次真实PID分别为44761（写前0次）和44774（写后1次），均实际退出`signal:SIGKILL`且PID核对ESRCH。屏障前先验证活进程不能reconcile；崩溃后目标/消息保持、pending保留、unknown/stopped:false，resume/prompt及空证据reconcile拒绝；pause/cancel不清账。独立读盘核对实际文件后显式reconcile，再经注入传输继续，写次数仍为0/1。重开与阻断均经新CLI；最后继续通过正式accept内Application执行，不冒称真实模型/HTTP/UI。证据保存在本次运行两个`crash-*/process-evidence.json`，含PID、退出、前后消息、任务/会话ID及核对依据。

P4真实反例报告`tmp/accept-vhq2iB/report.json`：死执行PID仍显示pending。根修复只在本Runtime无active且原执行PID已不存活时将中断显示为unknown，控制仍保留pending并要求证据；不把原有工具error改为unknown状态，不自动重放。PID复用、机器断电与逃离进程组等未覆盖。

P6复用`coordination.mjs`既有首条非空、态度、集合、历史编号禁复用、改动/受牵连项不继承同意、有效轮与幂等回归，未平行重写这些行为。新增CLI用例直接核对首条、等长重复抵消漏项、等长混外来ID、漏项、四种非法态度、过期版本、同ID异内容的具体诊断，并逐项比较完整任务/交互/执行快照严格不变；合法同提交重试保留2消息/1轮且全快照相等。重复ID原诊断缺陷由`tmp/accept-QhYd4p/report.json`实证，现包含具体重复/缺失/未知ID与预期/实际数。已授权参与者的协议reply拒绝在既有message中附当前版本/前表供修正，权限拒绝不附；无schema重构。原始错误与快照在`diagnostics-*/diagnostic-evidence.json`。

本轮绑定SHA-256：runtime=`e9351cd5c9dad323a77e5501cfa7ba0d037e0ad15344447a6dbaff4eac6be2f3`；team=`70a5eaaa964d9693ed8f7e5269b1c93ad135c90dacea1d326ecaa2e8dbf6114d`；recovery=`6be87335879b60cb999340ba4c24f5f528d38bdb9cb1d8357f1864e48292b721`；protocol-diagnostics=`61a6138e9df84c6bfa1b37f79f8dc2d560d122eb0304e8d2742bacde14c3ee97`；accept=`4053a48a6363ed242ac9ac4eaf7a3f06f4c5166b6752f2a20c048c2557fd43a5`。以下G04摘要是历史冻结基线，不替代本轮代码独立复验。

**仍有本地待验，不能仅归L3**：用户决策落账／按新标准复核及UI停止确认已在G08本地实施，见上文定向证据，待独立复验；自动可信项目配置入口、矩阵其他未覆盖门槛按独立审查结论处理，本目标不扩范围。真实模型、HTTP/UI、launcher/按钮未批准未执行；43绿只证明G07已测离线子集，整体未通过。

核验日期：2026-12-07。实施者：harness-builder-20261207；总目标T0001-G01仍待独立验收。Arendt已对G03两次独立34/0并verify，仍待其他冻结检验人；Carver提交的G02、G04均已限定独立检验并在bk完成，不推广为G01总通过。

最新独立结论：Arendt实际执行统一CLI `accept --stage all` 两次，均为**40组通过、0失败、退出0**，并在两个旧fixture库实际复跑R6控制反例：重复cancel/pause保留pending、unknown:true/stopped:false，resume退出1。原反例范围已关闭。本人读取其正式报告、E09复现结果并核对源文件摘要后补G04第3轮合法required票，bk已确认G04完成；**整体仍未通过，不能把40绿外推至全部P1–P8门槛**。本页保存正式报告索引与结果摘要，tmp仅存一次性原始材料。

| 证据版本 | 实际运行者与结果 | 原始报告（工程根相对路径） | 判定范围 |
|---|---|---|---|
| G03返修 | Arendt独立两次34/0，退出0 | tmp/accept-5QoW6A/report.json；tmp/accept-mZKKxu/report.json | G03限定verify；不覆盖后续G04 |
| G04追加R6前 | 本agent独立39/0；Arendt独立两次39/0，退出0 | tmp/accept-LDeU5T/report.json；tmp/accept-MTURsN/report.json；tmp/accept-CzjO32/report.json | 追加R6失败；旧绿报告不能解除质疑 |
| G04 R6返修 | Carver自测P2 5/0、all 40/0，退出0 | tmp/accept-RL1BfT/report.json；tmp/accept-MCEYM4/report.json | 实施者证据，不替代下行独立运行 |
| G04末版独立 | Arendt两次all 40/0、退出0；原CLI反例实跑符合 | tmp/accept-RF41ZL/report.json；tmp/accept-Y63JKc/report.json | E09限定差异与已测安全子集；G04已完成 |
| 本轮文档检查 | 本agentP7两次6/0，退出0 | tmp/accept-39C0tN/report.json；tmp/accept-s9kmIF/report.json | 静态/进程内入口；不冒作真实UI或R6独立全量 |

R6历史反例：unknown工具仍有pendingTools时，对该会话发cancel却返回stopped:true，GET仍有同一pending。可复制命令：`node frontend/cli.mjs api --db tmp/accept-CzjO32/repair-unknown.sqlite --method POST --path /api/sessions/b733ce0d-e4c1-4d29-9b23-9b6a783759f3/control --body '{"action":"cancel"}'`。Arendt在E08实际复现失败、E09末版同命令确认unknown/stopped:false，并在MTURsN旧库首次控制交叉验证；两个旧库因此有正式控制记录，原39/0报告未改写。返修归Carver，本agent没有修改实现。

末版绑定SHA-256：backend/runtime.mjs为`e22182cf8c6e2e824876e402636aca0102dca4e740dfd4e03112c8d25e6f6444`；backend/tests/boundaries.mjs为`a8277d0000821c0360f916279219fa277c15f153ef0f25ade972bf0cf9cc9479`。本agent实算与Arendt两跑前后记录一致。详情见方案目录acceptance.md:332的E09。

本次摘要修订后，统一CLI `accept --stage P7` 为6/0、退出0，报告tmp/accept-39C0tN/report.json；静态结构和进程内入口检查通过，但此既有集合不含R6控制后续，不能据此解除质疑。限定范围git diff --check无报错；未启动浏览器或服务。

Arendt独立G03基线：tmp/accept-5QoW6A与tmp/accept-mZKKxu连续两次34/0，核对FIFO修复、replacement、Pi错误链及产物；记录在方案目录acceptance.md E07。它不覆盖后来G04变更，不能外推。

### G04限定独立核验与新增边界

- P2：复用生产POSIX进程组runner，取消/超时后父子PID消失，回执后延迟文件不产生；Runtime先报告cancel_requested，实际结束后才清pending。生产exec白名单未放宽，未提供OS强沙箱。
- P3/P6：仅Runtime验证真实原生Team工具身份后，允许结构/schema及明确协议校验错误反馈、每工具至多2次修复；不消耗有效握手轮。必须同工具成功清账，未修复的普通final、超限、跨任务权限、unknown及冒名工具仍失败；unknown后续cancel停止语义已由R6末版原CLI反例及正反例确认，不清pending。
- P5：正式CLI测试worker经同Application发起run；第三进程持BEGIN IMMEDIATE时两个竞争者不能进入执行，释放后精确一个进入注入传输、另一方not_ready。覆盖同任务与不同任务同一规范化资源，不代表全量压力/崩溃场景通过。
- 证据边界：原生Team恢复仍是注入模型回复；真实子进程停止不等于可终止主动脱离进程组的所有后代；Windows不支持此runner。未把文件工具路径约束说成exec隔离。

分阶段再验：同入口`accept --stage P6` 5/0（tmp/accept-yOhNH8），P7 6/0（tmp/accept-2JwfNy），P8 10/0（tmp/accept-IEJT1M），均退出0。P7/P8包含JS语法、HTML唯一ID/本地资源与尾随空白检查；限定范围git diff --check无报错，但本工程尚未追踪，不能只靠该命令覆盖新增文件。未启动服务或浏览器。

### G03本轮返修及可复现证据

同一命令初跑`tmp/accept-UoS5Br/report.json`为32/2：合成任务污染共享FIFO、fixture错用new而非replacement；均已根因修正，未跳过测试。额外暴露Pi原生schema错误不含details.ok，已兼看isError并停止后续工具/模型调用，正式回归验证仅一次传输且文件未改。

- R1：删项待另一参与者显式deletion_confirmations；继续省略不确认、旧agree不确认，三段payload不变。Arendt已独立复验旧复现路径保持未决；新接口仍待整体验收。
- R2：合成Bearer/sk哨兵经CLI成功创建、API成功和异常、模型/工具消息及新SQLite记录均脱敏；原工具源文件保持不变。只保证已测格式，不清洗旧库、不识别任意秘密。
- R3：same/./file与same/file归一去重，根`.`与任意子路径双向排他；已有执行会话后禁止变目标/验收/依赖/资源，owner/priority可改且旧消息保留。
- P1/P4/P7：命名profile同CLI/API持久选择、独立会话工具子集和继续；死执行PID无pendingTools仍须带证据核对，再resume/run，不盲重放。讨论入口带原任务和完整三段schema。
- R4：P8两段带标号原文分别提取再汇总，断言全部出处、无遗漏及11/3计算；文件仅改单处后重读；既有坏函数固定测试先退出1、单点修复后退出0，范围外逐字不变。证据在同报告目录fixture-evidence.json。

### G02已限定独立核验：真实协议工具名

源码核对发现 `backend/provider.mjs` 将内部 `team.open/reply/read` 原样写入 Chat Completions 的 `function.name`。本机已安装的官方 OpenAI SDK `openai/resources/shared.d.ts:229–230` 明确只允许字母、数字、下划线、横线且最长64字符；含点名称不满足此契约。现有注入测试未验证这项约束，25/25不能证明真实Team工具请求兼容。

Carver在bk T0001-G02提交provider边界映射：保留内部原生名，外部合法非保留域名称原样保留，其他名称以fn_保留域加SHA256别名传输，并拒绝冲突；声明、assistant历史及响应调用名双向转换，未知或撤销工具响应拒绝。本人核对原缺陷、源码和严格回归，并按用户授权及bk required verify他人提交的G02；Arendt另有28/28及静态复核。G02已done，只覆盖provider边界，不是G01自认证，真实端点仍未验。本轮未修改provider。

Carver回执的单阶段结果：P1 7/0（`tmp/accept-uBnSmX/report.json`）、P6 4/0（`tmp/accept-QNnhmc/report.json`）、P8 7/0（`tmp/accept-H7toXd/report.json`）；本人本次只复跑all。在线正文获取未成功，协议依据为本机官方SDK类型正文；以上均非真实端点测试。

## 历史命令与结果

工作目录：`/Users/ychyang/Documents/Fuhua`。

```sh
node frontend/cli.mjs accept --stage all
node frontend/cli.mjs accept --stage P6
node frontend/cli.mjs accept --stage P8
git diff --check -- TeamHarness
```

`all`：21组通过、0失败，最终回归原始报告 `tmp/accept-ykSdSo/report.json`。P6单独4组通过（`tmp/accept-3IPHgk/report.json`）；P8单独5组通过（`tmp/accept-pWmlrT/report.json`）。限定范围 diff 检查无报错；新增文件还由正式静态测试检查语法/尾随空白。Node SQLite 报 experimental 警告；当前本机实测为 Node v24.12.0。

当时返修后 `all`：**25组通过、0失败**，原始报告 `tmp/accept-T6jpoD/report.json`。新增Team逐项验收到总交付、共识/依赖变更失效、负责人变化不得自审、说明/经验正式接口及跨Runtime活执行不能误核对等回归。P8单独7组通过（`tmp/accept-ADfTAM/report.json`）。这些是历史确定性本地验收，当前版本以页首索引为准。

最后界面入口调整后P7单独3组通过（含静态，`tmp/accept-o20QdM/report.json`），限定范围diff检查无报错；未启动浏览器服务，不代表真实UI流程通过。

补交付面后复验同一P8命令：5组通过、0失败（`tmp/accept-lmNavK/report.json`）；静态检查新增JSON解析、launcher候选命令字段及按钮候选`bash -n`。只解析候选，未执行启动命令或按钮。未因此新增真实端点/服务/UI通过项。

## P1–P8实现与验收边界

八阶段均已有本地实现；下列能力由正式CLI的确定性、文件/子进程及进程内API用例覆盖，Arendt已确认所测安全子集，不等于八阶段退出门槛全部通过。

| 阶段 | 已实现与离线证据 | 缺失或待真实验证 |
|---|---|---|
| P1 配置与最小Agent | 显式协议/HTTPS传输、env凭据引用、Pi回复隔离、禁网/无key/模拟401和404、超时取消；严格工具名映射；CLI/API命名profile切换持久化与脱敏 | 自动可信项目覆盖尚未接CLI；真实授权端点成功与真实错误；其他Pi/Node版本、依赖可移植性未验 |
| P2 工具池 | 参数先验；read/write/edit匹配与越界拒绝；受限exec、非零失败、限长；真实POSIX父子取消/超时与延迟写入核对；R6末版拒绝unknown误报停止 | 无OS强沙箱；Windows、主动脱离进程组后代及TOCTOU/硬链接等未测边界不作保证 |
| P3 执行循环 | 真实Pi核心读→改→读并核对落盘；普通工具错误停止、max_turns/上下文显式停止；原生Team特定错误限次纠正，未修复不得final | 真实模型持续正确选择工具的可靠性未验 |
| P4 保存与上下文 | SQLite重开、两会话隔离、工具回执/配置引用保存；G07真实进程写前/写后丢回执SIGKILL→CLI重开→证据核对继续，0/1次写不重放；待独立复验 | 广泛崩溃/机器断电、PID复用未覆盖 |
| P5 任务调度 | CLI/API建查改删、优先级/FIFO、依赖环、同对象锁；词法别名/根资源排他；旧任务冻结目标；实际双进程及SQLite写锁竞争只一执行 | 文件系统别名、全量并发压力/崩溃未全面证明，不承诺分布式exactly-once |
| P6 原生Team | 对等角色最小授权；三段schema/精确ID集合/稳定ID及删除确认；三轮唯一升级/幂等不重置；改动/受影响项重确认；G07补具体拒绝诊断、当前前表及全快照不变，待独立复验 | 未枚举边界与用户风险决策仍有缺口；后者另派实施。模拟语义审查不证明真实模型可靠互审 |
| P7 控制台 | 同Application的CLI/API/UI；命名配置、Agent工具子集/重开、任务/Team讨论入口；进程内CRUD/控制/验收与静态资源检查 | 未启动服务；真实浏览器配置→Agent/Team→产物→验收→重开、窄屏、正式按钮/单实例重启均未验 |
| P8 综合交付 | 双源文字提取/出处计算、单点文件差异、坏函数先失败后修复实执行；逐项独立验收→依赖→总验收；修订失效/返工历史；独立一致部分先做、未决依赖等待 | 真实模型独立互审与整体用户实操未验；全部阶段退出门槛未全部通过 |

测试传输均为注入对象，不建立HTTP监听，不访问真实provider。执行循环使用已安装的真实Pi core；文件和代码fixture实际执行。不得把这两点写成真实模型通过。

## 仍缺失与待验（不是全部归咎L3）

- **正式CLI额外实证**：见[workflow.md](workflow.md)。隔离tmp/cli-workflow-ISNMz1，经独立CLI进程完成profile选择/空工具会话重开、任务建改、Team漏答拒绝不计轮→纠正至v2/1轮；未授权仍不可执行。默认禁网agent退出1并持久error，临时未运行任务经DELETE后列表消失。非真实模型成功或UI验收。
- **G04限定完成**：Carver返修后，Arendt原CLI反例及两次40/0符合，required两人已投并由bk确认完成；不解除G01整体验收及未测边界。
- **未实现交付面**：CLI配置文件可编辑与命名选择已具备，但UI不创建任意新provider/profile、不收密钥；自动可信项目覆盖尚未接CLI，不能把底层config函数当完整入口。保持范围，不静默加平台。
- **待独立收敛**：G03已取得Arendt限定verify，仍待另一冻结检验人；G05用户CLI实证与G06正式摘要亦须独立检验。G01总验收仍未通过。
- **须L3后实测**：真实授权模型一次冒烟；正式launcher登记与唯一桌面按钮、单实例起停；真实浏览器配置→Agent/Team→产物→验收→关闭重开完整流程。当前只有候选和进程内/静态证据。

## 工程与启动状态

正式运行数据归 `backend/data/`（默认 `harness.sqlite`），未把正式任务/会话放在tmp。`README.md`、API说明、施工规范、devlog、frontend/backend/tmp及忽略规则已具备。

只读核对：本工程不在正式launcher配置中；桌面 `TeamHarness.command` 不存在；候选8765未被正式配置占用，核验时lsof未见监听。未修改正式登记或创建桌面按钮。

浏览器工具 `list_pages` 返回当前profile已占用，未连接成功；没有另起bridge/浏览器或服务。视觉/交互未验。候选和具体L3操作见 `frontend/operations-proposal.md`。
