# HTTP 与 CLI

服务根为 `http://127.0.0.1:8765/api/v2`，下表路径相对此根。只在受信任的本机使用。写请求使用 `Content-Type: application/json`。动态路径段须分别进行 URL 编码。脚本应检查 HTTP 状态和错误正文，不要在超时后盲目重复写请求。

## 只读检查

```sh
export HARNESS_RUNTIME_MODE=rust-http
export HARNESS_RUST_HTTP_ORIGIN=http://127.0.0.1:8765
node src/interfaces/cli/main.mjs help
node src/interfaces/cli/main.mjs api --path /api/v2/conversations
node src/interfaces/cli/main.mjs api --path /api/v2/conversations/default/state
```

`api` 是 Rust HTTP 客户端，不启动另一个后台服务。用 `--method` 指定请求方法，`--body` 或 `--input` 提供 JSON。保存会话请替换 `default` 为实际 UUID；短路径如 `/state` 访问默认会话，不跟随浏览器选中的会话。

## 全局配置和会话目录

| 方法 | 路径 | 用途 |
|---|---|---|
| GET / PATCH | `/harness` | 读取配置、`revision`、技能扫描结果；保存时附 `expected_revision`，冲突后重读 |
| GET | `/agent-library?schema=canonical` | 读取 `versions` 和可用 `profiles` |
| PATCH | `/agent-library` | 全局改名 `{"previous":"Review","id":"Reviewer"}`，不创建版本。关联会话忙碌或新 ID 冲突时拒绝。 |
| POST | `/agent-library` | 创建成员版本，如 `{"id":"Review","profile":"baizhi-deepseek-flash","prompt":"独立核验证据。","tools":["read"],"skills":[]}` |
| GET | `/conversations` | 返回 `sessions`、`presets`、`default_workspace`、`available_modes` 和按会话 ID 索引的 `activity`（`running`、`total`、`unanswered`）；缺少的状态表示未知 |
| POST | `/conversations` | 新建，示例 `{"title":"导出复核","agents":["Review"],"permission_mode":"read-only"}`；可带 `workspace` 绝对路径 |
| GET / PATCH | `/conversations/:id` | 读取会话或用 `{"title":"新名称"}` 改名 |
| DELETE | `/conversations/:id` | 默认拒绝有未完成派发的会话。用户确认后可传 `{"stop":true}`，先停止指定会话再归档，即使有待核对记录也可删除。检查 `archived` 回执；保留工作区和审计记录，不能删除默认会话 |

Harness 配置可分别提交 `system_prompt`、`profiles`、`skills_root` 或 `agent_colors`。颜色为成员 ID 到 0–359 整数色相的映射，单项 `null` 清除自定义色。`skills_root: null` 恢复默认目录。管理接口使用网页的配置投影，不要直接提交完整磁盘配置或密钥。示例见[配置指南](configuration.md)。

## 会话接口

以下路径统一加前缀 `/conversations/:id`。

| 方法 | 路径 | 参数与回执 |
|---|---|---|
| GET | `/state` | `participants`、`agents`、`messages`、`stream`、`goals`、`questions`、`running`、`queued`、`dispatch_needs_check`、`pending_async_tools` 等 |
| POST | `/chat` | `{"text":"请报告当前进度","run":true}`；也接受[工作流命令](workflow.md)。普通消息 `run:false` 仅记录，提及不打断成员 |
| POST | `/stop` | `{}`，停止会话执行，返回 `stopped`；不是成员的停工广播 |
| GET / PATCH | `/permission` | 读取有效权限及各档可用原因；提交 `{"mode":"workspace-write"}` 或 `{"concurrency":2}`，并发范围默认 1–8（可通过 `TEAMHARNESS_SESSION_LIMIT` 配置至 1–16） |
| GET / PATCH | `/config` | 读取工作区提示词映射、文本和读取错误；修改时提交完整 `workspace_prompt` 映射，不可用它换工作区或增删成员 |
| POST | `/config/migrate` | 将回退配置固化为显式配置，检查 `changed` |
| GET | `/trace?recent=1&limit=200` | 运行轨迹；与模型 `trace` 工具、网页「事件流」不是同一接口 |
| GET | `/audit?after=0&limit=100` | 分页读取审计记录，`limit` 为 1–500 |
| POST | `/view` | 消息检索，如 `{"query":"导出","include_session":[],"limit":30}`；不会创建网页检索页签 |

创建两个目标只需一次请求，JSON 中的 `\n` 是换行：

```json
{"text":"/goal @Build @Review 复核导出 --non-blocking\n/goal @Review 检查安装步骤 --max-rounds=5","run":true}
```

创建前确保两人都已加入。目标回执含 `kind: "goal"` 和 `goals`。HTTP 接收成功不意味着 Agent 已完成。查看 `goals[].status`、`round`、`max_rounds`、`non_blocking`、`reason` 与 `member_status`，按返回编号操作。编辑、答复和控制命令单独发送，不与创建混合。

`schedule_version: 2` 的目标用 `continuous`、`deadline_at`、`hold_until_deadline` 表示调度策略。`idle` 是正常待命，不表示失败或已完成；`next_review_at` 为空时不会自动发起定时复核。时间均为 Unix 毫秒。外部控制器不得根据 `status !== 'running'` 自动编辑或恢复目标。`limit` 包括轮次用尽和截止时间到达，具体见 `reason`。

```json
{"text":"/goal answer Q-0001 \"保留 CSV\"","run":true}
```

`questions[]` 保留背景、问题、选项及已确认的 `answer`。对普通聊天不要传 `request_id`，不要通过 `targets` 代替正文中的 `@成员`。

## 成员接口

以下路径统一加前缀 `/conversations/:id/agents/:agent`。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET / PATCH | `/settings` | 查看 `writable`、`revision`、只读的 `personal_prompt`。按需修改 `tools`、`skills`、`reasoning_effort`，带上读取到的版本号 |
| PATCH | `/reception` | `{"blocked":true}` 暂停，`false` 恢复 |
| GET | `/transcript` | 最近执行记录；用 `?before=<older_cursor>` 向前翻页，游标为空时停止 |
| GET | `/transcript?stream=delta` | SSE 增量；定位历史消息和实时展示共用此成员时间线 |
| GET | `/context` | 当前成员上下文预览 |
| POST | `/compact` | 可传 `{"instructions":"保留未解决的复核项"}`，返回 `compacted` 或 `not_needed` |
| GET / PATCH | `/workspace-prompt` | 读取 `content`、`version`、`fixed`、`commanders` 和版本列表。提交 `{"content":"负责复核","expected_version":0}`，版本不匹配时重新读取 |
| GET | `/workspace-prompt/versions/:number` | 查询指定版本的工作规范正文 |
| POST | `/workspace-prompt/rollback` | `{"version":1,"reason":"恢复已核对的说明"}`，受宿主授权和版本检查约束 |

接口实现见 [Rust 路由](../src/prototypes/r5-sealed-api/src/runtime.rs)，前端请求及校验见[网页客户端](../src/interfaces/web/lib/harness-api.ts)。Agent 可调用的工具和这些 HTTP 端点不是一一对应关系，见[工具协议](tools.md)。
