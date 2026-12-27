# Agent 工具协议

固定协作工具是 `broadcast`、`send_message`、`ask_for_confirmation`、`stop_working`、`trace` 和 `update_workspace_prompt`。工作区文件工具按成员配置和权限提供，`skill` 随已启用技能提供。以下 JSON 是工具参数，不是发到聊天框的命令。

## 更新会话工作规范

`update_workspace_prompt` 用 `{"content":"验收阶段逐项复核交付结果，报告未验证项"}` 完整替换自己在当前会话的工作规范，空串清空。调整时保留仍适用的规则。指挥官可以加 `"agent":"Review"` 指定其他当前成员。只读工作区也可用，因为不修改文件。支持 `async`；需要立即指派任务时，先确认写入成功，再用 `send_message` 联系对方。修改规范本身不会唤醒成员。

## 广播与点对点

`broadcast` 要求 `audience`、`type`、`subject`、`text`。标题和正文不得为空；标题最多 512 个 UTF-8 字节。可附 `references` 和 `evidence` 字符串数组。类型不是标题。

```json
{"audience":"user","type":"update","subject":"导出回归通过","text":"已复现并修复空文件导出，复核仍在进行。","evidence":["tests/export.test.mjs"]}
```

| 类型 | 用途 | 收件范围 |
|---|---|---|
| `chat` | 非任务交流 | `user` 立即给用户，队友延迟同步；`team` 通知并唤醒队友 |
| `update` | 进展、决定、反馈、结论 | 同上；目标报告必须面向用户 |
| `private` | 私信用户 | 仅 `audience=user`，不同步队友 |

广播串行提交。若有尚未读到的竞争广播，本次不发送。调用者获得挤占信道的广播和 `channel_conflict`，错误可唤醒调用者；先阅读新内容，再决定是否重发以及如何改写。Chat Completions 可把广播与错误放在同一工具回执中以保持调用配对。

`send_message` 必填 `text`，`targets` 与 `reply_to` 二选一。`reply_to` 填自己收到的原消息 ID，仅回复原发送人；需通知多名成员时显式列出 `targets`。收件人收到正文，其他成员只收到标明双方的旁观通知。用户能在主对话展开全文，不能传递密钥。重要协作结论用 `broadcast(audience=user,type=update)` 主动汇报；用户没看到交流时，补报参与者、消息编号、结论、分歧和下一步。

```json
{"targets":["Review"],"type":"request","subject":"请核对边界","text":"请独立验证空文件导出。","points":["结果文件可重新打开"]}
```

```json
{"reply_to":"M-0001","text":"已验证，结果文件可以重新打开。"}
```

普通私信可只写正文和收件信息。结构化协商类型为 `request`、`feedback`、`proposal`、`decision`、`update`、`question`，新结构化私信需标题，回复可省。这里的 `question` 是队友协商，不创建用户问题卡。

## 用户决策与停工

`ask_for_confirmation` 要求非空背景、问题和至少两个非空选项。用户可另选自行判断或输入答复，不必在数组中重复。同步提问让出执行槽等待定向答复，异步提问可先做独立工作。问答延迟同步队友，不作为聊天消息供 `trace` 检索。

```json
{"background":"导出格式会影响现有导入脚本。","question":"默认导出哪种格式？","options":["保留 CSV","改为 JSON"],"async":true}
```

- 会话禁问返回「当前会话禁止提问，请自行判断」。
- 非阻塞目标返回「当前目标被用户设置为非阻塞目标，请在尽可能推进目标的前提下自行判断」。

同步 `stop_working` 必须传非空 `reason`。新目标可附 `status`，公开理由同时作为目标报告：`continue` 说明下一步，`wait` 说明唤醒条件，`blocked` 说明外部依赖，`done` 提供整个目标完成的证据。省略时仍须按下文广播目标报告。每次成功暂停都会以「成员名暂停当前工作」为标题发布进展，正文为理由，延迟同步队友。不要在理由里复述私密内容。后台调用不会结束当前运行。

## 目标报告

`stop_working` 成功回执始终包含 `goalIntentRecorded`，只表示是否记录意图，不代表下一轮已获准。省略 `status`、后台调用或无目标关联时为 `false`。已明确关联目标的普通派发只可用 `continue` 申请待命成员续跑。报告优先级及跨派发补报见[应用指南](goal-v2-guide.md)。

在对应目标派发内调用 `broadcast`，使用 `audience=user`、`type=update`，标记写在 **`text` 开头**，不是标题、证据列表或停工理由。未达成时报告新增进展。普通进展不撤销已提交的确认。

普通目标派发未成功报告就同步停工时返回 `goal_report_required`，仍在原派发内，先补报再停工。若之前的派发已正常结束但缺报告，原成员可在后续普通对话中明确广播 `[GOAL_DONE] G-0001 验证证据`。宿主按运行代次、编号、成员和派发顺序核对，不接受其他目标的派发、无编号或无证据的补交，也不会用它覆盖执行失败、取消或待核对状态。

| 正文示例 | 含义 |
|---|---|
| `[GOAL_DONE] 导出和回读全部通过，证据见测试日志。` | 本人确认整个目标完成 |
| `[GOAL_RESUME] G-0001 复核发现乱码，需返工。` | 撤回本人确认；V2 中已报告并待命的成员也可凭新证据申请有限续跑 |
| `[GOAL_BLOCKED] 需要用户提供缺少的输入文件。` | 普通目标报告阻塞；非阻塞目标要求继续自主判断 |
| `[GOAL_EXHAUSTED] 已完成离线验证，缺少浏览器，须补齐交互环境才能继续。` | 非阻塞目标的能力耗尽确认，不是完成 |

## 检索、技能与工作区

| 工具 | 示例参数与边界 |
|---|---|
| `trace` | `{"query":"导出"}` 检索可见消息；`{"action":"history","agent":"Review"}` 查执行历史。其他成员只公开工具名、状态和调用引用等有限信息 |
| `skill` | `{"name":"free-web-search"}` 读取已启用技能说明，不接受任意文件路径 |
| `read` | `{"path":"README.md"}` 读取 UTF-8 文本，不负责列目录 |
| `write` | `{"path":"notes/result.txt","content":"通过"}` 创建或覆盖，不能当作追加 |
| `edit` | `{"path":"notes/result.txt","old":"通过","replacement":"已复核"}` 要求旧文本唯一匹配 |
| `bash` | `{"command":"ls -la","timeout":30}` 非交互命令，默认 120 秒，可设 1–600 秒 |

`bash` 在启动前拒绝命令文本中带内嵌凭据的 HTTP(S) URL，返回 `credential_in_url`。此检查不展开变量或读取脚本，不保证拦截运行时才组装出来的 URL。

同步和异步 `bash` 都禁止直接调用 `sleep`。宿主按 Bash 语法检查命令，发现后整条拒绝，返回 `sleep_disabled`，不执行前后任何步骤。注释、普通文本和文件名不受影响。此规则不检查外部脚本内部行为。请直接检查状态，或给实际耗时的任务加 `async: true`，由完成回执唤醒，不要空等或反复轮询。

原生文件工具有 256 KiB 文本限制；工作区档用根目录相对路径。先检查上一步回执，再执行依赖该结果的写入。权限拒绝或超时后核对实际文件，不要盲目重复操作。

## 异步回执

工具默认同步。给原参数增加 `async: true`，不改工具名。例如 `bash` 的参数为 `{"command":"npm test","async":true}`。初次回执表示已登记，不代表执行成功；最终结果、错误或超时由 Harness 送回，忙碌时在可用推理边界读取，空闲时可唤醒。无需专用等待工具。自定义工具也要遵守取消信号，后台执行不会自动隔离阻塞事件循环的代码，也不能撤销已产生的副作用。

契约来源：[消息工具](../src/prototypes/team-runtime-host/ledger-tool-definitions.mjs) · [宿主校验](../src/prototypes/team-runtime-host/src/chat_tools.rs) · [工作区工具](../src/prototypes/team-runtime-host/chat-tools.mjs)。
