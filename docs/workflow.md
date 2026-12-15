# 当前用户工作流

## Skills 和目标模式

1. 在 Harness 管理中检查技能根目录。每个子目录内的 `SKILL.md` 须包含 `name`（与目录名相同）和 `description`。只挂载可信目录。可用目录符号链接；技能说明文件本身须为普通文件。
2. 在 Agent 库为各成员选择技能；会话内可在成员配置中进一步关闭部分技能。没有勾选技能的 Agent 不获得 `skill` 入口。技能说明中提到的脚本、网络和其他工具不自动获权。
3. 先建立任务，使用任务卡片上的真实编号。输入 `--` 可补全活动任务。Shift+Enter 换行，Enter 发送，例如：

```text
/goal @符华 @千音 --T-0001
/goal @千音 --T-0002 --max-rounds=5
```

每行一个目标，按提及顺序接力，一轮内每位成员各执行一次。成员向用户报告进度；用 `[GOAL_DONE]` 加证据表示本轮通过，`[GOAL_BLOCKED]` 加原因表示需要介入。全员同轮通过后，用户仍需核验证据，用 `/satisfy_task` 结项。

在任务卡片查看轮次、执行人和阻塞原因，或发送 `/goal list`。暂停、恢复、取消使用目标号而非任务号，例如 `/goal pause G-0001`。达到轮次上限后不再自动推进，检查进度后可重新发起。

状态：**已执行本机离线验收，待独立复验**。当前体系为 V1–V9；用户入口是聊天框原语，右侧工作交互流的任务卡片支持控制 Goal。验收结果以 [acceptance.md](acceptance.md) 为准，字段以 [API.md](API.md) 为准。

## 新建一段空白对话

点击顶部 `+`，填写会话名称，勾选一名或多名已配置的 Agent，再点击「创建会话」。创建后从普通聊天或斜杠原语开始工作。顶部下拉框可以回到默认历史或重新进入新会话。重新加载页面后，URL 中的会话会恢复。右栏的数据始终对应当前会话。

## 查看或调整会话成员权限

在聊天框输入 `/permission` 选成员，或以 `/permission @成员` 直接打开；`/help permission` 显示本地帮助。设置按会话、按成员保存，也可继续编辑 `AGENTS.md`。固定信道不能取消；只可选择预设已有且允许调整的工具。本次未开放 `list_directory`、`disk_usage`。以上入口已离线复验，未部署到正式 `8765`。

## 隔离演练

在工程根 `~/Documents/TeamHarness` 执行；下列命令只写临时库，不动正式数据、不调用模型：

```sh
ROOT="$HOME/Documents/TeamHarness"
CLI="$ROOT/src/interfaces/cli/main.mjs"
DEMO=$(mktemp -d "$ROOT/tmp/v2-workflow-XXXXXX")
api() { node "$CLI" api --db "$DEMO/records.sqlite" "$@"; }

api --path /api/v2/state
api --method POST --path /api/v2/chat --body '{"text":"/add_agent @D","run":false}'
api --path /api/v2/roster
```

预期：初始成员 `A/B/C`；`/add_agent @D` 后成员变为 `A/B/C/D`，工作交互流出现 `agent_added`。网络默认关闭，`run:false` 只记录不唤醒模型。

## 建任务与分配

```sh
api --method POST --path /api/v2/chat --body '{"text":"/new_task 核对方案 | 验证任务与事项解耦 | 右侧任务出现且可结项 @A @B","run":false}'
api --path /api/v2/tasks
```

预期：生成 `T-0001`；标题“核对方案”，目标“验证任务与事项解耦”，验收“右侧任务出现且可结项”；负责人 A，参与者 A/B。命令原文作为用户消息广播，内部签发并立即消费 `new_task` 授权。

无 `@` 时默认全员；未知成员报 `targets`。`@` 只从命令结尾连续段解析，正文里的 `@` 不会被误判。

## 事项挂载与解耦

```sh
api --method POST --path /api/v2/chat --body '{"text":"/event 方案核对 | 给出原文证据 @B --task T-0001","run":false}'
api --path /api/v2/events
```

预期：生成 `E-0001`，`task_id=T-0001`，`assignee=["B"]`，状态 `proposed`。事项也可以省略 `--task` 独立存在。事项结项不改变任务状态；任务结项也不要求事项先结项。

## 任务结项

```sh
api --method POST --path /api/v2/chat --body '{"text":"/satisfy_task T-0001 用户核对通过","run":false}'
api --path /api/v2/tasks
```

预期为 `T-0001.status=done`、`close_evidence=用户核对通过`，`E-0001` 仍为 `proposed`。再次结项报“任务已结束”，不存在的任务报“结项授权必须指向已有任务”。只有用户 `/satisfy_task` 可以结项。

## 成员管理与命令帮助

```sh
api --method POST --path /api/v2/chat --body '{"text":"/remove_agent @D","run":false}'
api --method POST --path /api/v2/chat --body '{"text":"/list_agent"}'
api --method POST --path /api/v2/chat --body '{"text":"/help"}'
api --path /api/v2/roster
```

预期：成员回到 `A/B/C`；工作交互流出现 `agent_removed`。移除运行中的 Agent 会中断其会话并清理队列；最后一名 Agent 不能移除。

`/list_agent` 列出当前会话的 A、B、C。`/help` 在会话中显示语法、示例和执行规则。查询期间，运行中的 Agent 继续工作。

`/stop` 与界面的停止按钮使用同一执行路径。它停止当前会话的执行并清空待派发工作，已生效的操作保留。

## Agent 间协作

Agent 使用 `broadcast_to_team({text, audience:"user"})` 向用户发言。问候、答复、澄清和进度均可直接发送，单条建议 ≤200 字。普通模型回复保留在内部。点对点链路如下。

公开发言立即显示给用户，其他成员随后在模型上下文中收到发言者和正文。两名成员同时准备公开答复时，尚未收到先前发言的成员会收到「信道冲突」及对应发言，并可据此重新发布。

- `send_message_to_team_member`：`targets` 至少一个；可选 `task_id`/`event_id` 挂载信息；`points` 是结构化信息点，`text` 是自由信息。
- `reply_message` 回复原消息并投递给原发送者。发送与回复都继续当前运行，空闲收件人立即唤醒，忙碌收件人在下一可用模型轮读取。正文仅供通信双方查阅。
- `satisfy_item`：申请事项结项，必须指定另一成员核查。
- `review_item`：指定核查者裁决；通过则事项结项，驳回则回到工作中。
- `stop_working` 结束本轮并进入空闲。事项核查可建立有期限的等待。
- `view`：按倒排索引检索任务、事项、聊天；`include_session` 可附加指定 Agent 会话，结果超 20k 截断。
- `handoff` 把控制权交还用户，聊天区显示状态。需要向用户说明时先调用发言工具。

Agent 之间地位对等，允许反驳与辩论；审查结论必须带实际证据，不把同意当事实证明，也不承诺消灭幻觉。

## 生命周期

1. 用户发 `/new_task`：硬停止运行中会话 → 写用户消息 → 签发/消费 `new_task` 授权 → 建任务 → 广播 `task_created` → 派发 `@成员`。
2. 用户发 `/event`：写用户消息 → 建事项（可挂任务）→ 广播 `event_created` → 派发 `@成员`。
3. Agent 执行时读取共享广播和收件箱。面向用户发言用 `audience=user`，共享给队友用 `audience=team`。无事可做时用 `stop_working` 进入空闲。
4. 事项结项：Agent 申请 → 另一 Agent 核查 → 通过 `done` 或驳回 `working`。
5. 任务结项：只能用户 `/satisfy_task`；事件状态不阻塞任务。
6. 用户硬停止：中断所有运行中会话并标记 `interrupted`；新用户消息可以重新唤醒。

## API 与命令

```sh
api --path /api/v2/state
api --method POST --path /api/v2/view --body '{"query":"方案核对","include_session":["B"],"limit":20}'
api --method POST --path /api/v2/stop --body '{}'
api --method POST --path /api/v2/run --body '{"agent":"A"}'
```

`POST /api/v2/chat` 的文本以 `/` 开头时走原语。普通消息全员收到，唤醒空闲成员而不打断忙碌成员。`@Agent` 打断指定成员，`@all` 打断全员。创建和结项任务分别使用 `/new_task` 和 `/satisfy_task`。`POST /api/v2/events` 保留为受信本机兼容入口。

## 真实浏览器验收

2026-12-08，真实 Chrome，本机 `http://127.0.0.1:8765/`，离线记录模式：

| 操作 | 实际结果 |
|---|---|
| `/add_agent @D` | 3 Agents → 4 Agents，流中出现“用户把 D 加入队伍” |
| `/new_task 原语闭环验收 \| 验证 ... 与 @分配 \| ... @A @B` | 生成 `T-0002`，正文 `@分配` 未被误判，负责人 A、参与者 A/B |
| `/event 原语事项 \| ... @B --task T-0002` | 生成 `E-0002`，挂载 `T-0002`，执行者 B，状态待开始 |
| `/satisfy_task T-0002 浏览器原语链验收通过` | `T-0002` 已结项，`E-0002` 仍待开始 |
| `/remove_agent @D` | 回到 3 Agents |
| `/help` | 帮助写入工作交互流 |
| 右侧检索“原语事项” | 命中 `event_created E-0002` 与用户消息 `M-0005` |

首次浏览器操作曾复现一个真实缺陷：正文中的 `@分配` 被当成 Agent 目标。已改为只解析命令结尾连续 `@提及`，并补 V9 回归。Agent 侧工具同样受成员表约束：`team_task` 的 `participants`、`team_event` 的 `assignee`、`send_message_to_team_member` 的 `targets` 指向非成员时返回 `targets` 错误；`accept --stage V9` 10/0、`accept --stage all` 102/0。

## 真实模型尝试（baizhi / deepseek-flash）

用 `https://ai-api-gateway.app.baizhi.cloud/api/openai/` + `deepseek-flash`，在进程内 `Application` 上跑 A/B 双 Agent：

1. `/add_agent @C` 后 `/new_task ... @A @B`，A 用 `team_event create` 建 `E-0001`，用 `send_message_to_team_member` 点对点请 B 审查。
2. B 用 `reply_message` 回“同意 + 风险”；A 原地修订并发起 `satisfy_item`（核查者 B），B 用 `review_item` 通过。
3. 用户广播请 B 记录风险事项；B 建 `E-0002` 并发起 `satisfy_item`（核查者 A），A 用 `review_item` 通过。
4. `/satisfy_task T-0001` 结项；最终 `T-0001` done、`E-0001`/`E-0002` done，12 个会话全部 `ended`。

运行前必须在配置 `tools` 中列出 11 个原生工具，否则开跑前报 `tools_not_granted`；`view` 只返回摘要，正文用 `team_task/team_event get`；`satisfy_item`/`review_item` 会自动唤醒对方；`status` 只用于列表过滤，`update` 不接受。真实运行暴露的五个问题（view 参数、kinds 别名、复核不唤醒、无工具时伪造调用、status 静默忽略）均已修复并有回归。单次运行约 4–5 分钟；`max_turns=8` 时曾出现 3 个 `turn_limit`，提高到 12 后正常结束。浏览器端同链路也已跑通（`tmp/real-20261208/http.sqlite`）。

## 边界

- 真实 provider 只在进程内 `Application` 验证过（baizhi + deepseek-flash），未通过 HTTP/浏览器跑同一会话。
- 多用户并发、长时间运行、模型事实正确性未验；Agent 消息里的 revision/seq 等细节仍须以数据层为准。
- 浏览器验收在正式库留下 `T-0001`/`T-0002` 与 `E-0001`/`E-0002` 作为证据记录，未擅自删除正式数据。
- 旧 P1–P8 三段握手与旧任务控制台仍保留代码和回归，不是当前用户路径；当前路径以 V1–V9 为准。
