# TeamHarness Goal V2：应用接入与排障

适用于使用工作台、HTTP API 或自建任务驱动程序的同事。以下用两个成员 `Build`、`Review` 协作核对一份导出文件。示例编号请替换为**当前会话**返回的编号。没有新增工具，也不需要接入新的消息协议。

## 1. 最常用的四种操作

| 目的 | 发到会话的文本 | 实际行为 |
|---|---|---|
| 启动任务 | `/goal @Build @Review 核对导出行数、列名和样例，给出证据 --duration=2h` | 两人各自执行，按成员续跑，全员确认才完成 |
| 补充材料，不打断 | `G-0001 新版字段表已放在 schema.csv，请核对` | 群聊可见；对符合条件的目标成员关联未读派发，不强制重启正在工作的成员 |
| 立即纠正一个成员的方向 | `@Build G-0001 停止旧比对，先检查已生成文件` | 中断该成员当前和排队中的工作；仅指定目标可接入这条新输入 |
| 仅记录 | HTTP `{"text":"已记录本次变更","run":false}` | 记入会话，不立即派发，也不触发点名中断 |

日常补充优先用第二种。编号单独占一个词，后面留空格，不要写成 `G-0001：`。一条消息只放一个目标编号。不要把普通群聊当私信；不要把 `@成员` 或 `@all` 当作提醒模板。点名可能影响该成员在其他目标里的工作。`@all` 或普通点名覆盖全部在场成员时会切换执行代次，原目标可能暂停；单成员会话中明确指定有效目标的 `@Build G-0001 ...` 是例外。

## 2. HTTP 应用怎么接

先 `GET /api/v2/conversations` 取得会话 UUID。下面的 `SESSION` 不是 Goal ID。短路径 `/api/v2/state` 指向默认会话，不一定是浏览器正在查看的会话。

```sh
SESSION='替换为会话 UUID'
BASE="http://127.0.0.1:8765/api/v2/conversations/$SESSION"
curl -fsS "$BASE/state" | jq '{running,queued,pending_async_tools,dispatch_needs_check,
  goals:[.goals[] | {id,status,reason,member_status,member_rounds,renewals,
    review_count,review_agent,next_review_at,final_review_at,deadline_at}]}'
```

确认目标、成员、工作区和权限后再发送。以下是**会产生派发**的例子，不要在轮询循环中执行：

```sh
curl -fsS "$BASE/chat" -H 'Content-Type: application/json' \
  -d '{"text":"G-0001 新版字段表已放在 schema.csv，请核对","run":true}'
```

应用应保存创建回执中的目标 ID，按会话和 ID 找目标，不取 `goals[0]`。HTTP 成功只说明收到消息。发送超时先查消息和派发，避免重复提交。不要用 `idle` 触发自动 `/goal resume`，也不要靠每隔几分钟重新发同一段文字维持活跃。

## 3. 给 Agent 的工作约定

可直接在任务说明中加入以下内容：

> 先分工并核对已有产物。受阻时按相关性用 `send_message` 逐个询问队友，说明目标编号、已试路径、需要的证据和可继续条件。收到求助用 `reply_to` 回原消息；没有答案就明确说明，不循环转问。能推进独立工作就先做。没有新证据不重复同一操作，执行结果未知时先核对。个人分工结束不等于整个目标已完成。

目标工作轮用同步 `stop_working` 收尾。`reason` 公开可见，不要写入凭据或私密内容。

| 情况 | 推荐收尾 | 判断依据 |
|---|---|---|
| 还有独立下一步 | `status=continue` | 说明下一步和新依据，受预算约束 |
| 等待具体输入 | `status=wait` | 记录已问对象、缺什么、什么事件可唤醒 |
| 必须依赖外部条件 | `status=blocked` | 记录缺口和解除条件，成员状态为 `external` |
| 能证明整个目标完成 | `status=done` | 给出覆盖整体验收条件的证据，不替同事确认 |
| 非阻塞目标确无可行工作 | 先广播 `[GOAL_EXHAUSTED]` 和证据，再只传 `reason` 停工 | 必须全员分别确认；单次失败或暂时等待不算耗尽 |

广播用 `audience=user,type=update`，标记必须在 `text` 正文开头，不放在标题，不加粗，不加列表前缀。例如：

```json
{"audience":"user","type":"update","subject":"缺少输入","text":"[GOAL_BLOCKED] G-0001 缺少原始字段表，已核查导出目录"}
```

普通目标中，同轮有效阻塞报告后再 `wait`，会按外部依赖结算。明确的 `continue`、`done`、`blocked` 优先。不要先发完成票或耗尽票再写 `wait`，后者会保留待命语义。省略 `status` 时仍需满足原有的公开报告检查。非阻塞目标拒收相应的阻塞广播时，应检查工具回执，不要反复换格式发送。

**格式错误怎么处理：** `[GOAL_BLOCKED]` 放在 `subject` 开头会被拒绝，不会自动搬到正文。目标轮可从本轮取得编号；普通派发的补报必须在正文指定编号。工具报 `arguments` 时按提示修改，报 `non_blocking` 时不要重发。不要根据广播是否出现在聊天里判断状态是否生效，等派发结束后核对对应成员的 `member_status` 和 `reports`。

**工作台显示：** 群聊进展保持纯文本预览，展开“消息详情”后可查看 Markdown 正文、证据和引用；点对点详情也支持表格、列表、引用和围栏代码块。只为 HTTP/HTTPS 链接提供跳转，不加载外部图片。展示格式不会改写消息原文，Goal 标记仍须用纯文本。

## 4. 为什么人在工作，Goal 却是 idle

`running`、`queued` 反映会话执行情况；`goals[].member_status` 只描述目标内的工作。成功的 `stop_working` 回执始终包含布尔值 `goalIntentRecorded`。`false` 表示没有写入意图（包括未传 `status` 和后台调用），不等于已提交的公开报告无效。`true` 表示记录成功，不等于已经排到下一轮。

- 关联普通轮：派发自带明确且不冲突的 `policyGoal` 或 `wakeGoal` 时，`stop_working({"status":"continue","reason":"已收到字段表，下一步逐列比对"})` 可以申请续跑。仅在该派发成功收尾后处理，要求本人的原轮次更早、仍为 `wait` 且有报告。沿用代次、截止、轮次、待核对派发和连续续跑上限 3 次的检查，不刷新额度。查看 `member_rounds`、`renewals`、`dispatches` 验证，不要重复申请。无关联聊天不猜目标，其他 `status` 不跨轮投票。

- 私信：优先用 `reply_to`。同一执行代次的原消息可以为无目标的回复提供归属；两个不同目标冲突时不自动归属。消息已由正在工作的成员读取时，不再追加一次派发。
- 成员待命后发现新证据：可在公开 `update` 正文写 `[GOAL_RESUME] G-0001 已取得字段表，下一步核对列名`。这是成员申请继续自己的工作，不是用户重启整个目标。要求原有报告非空、身份匹配、目标仍可运行、剩余额度足够且无待核对派发。
- 普通目标的待命成员在另一派发中补报外部依赖：用上面的完整 `[GOAL_BLOCKED] G-0001 ...` 写法。只接收同一成员、同一代次、比原工作轮更新且成功结束的派发；原工作轮必须已确认结束且无失败。不会从无编号的普通广播猜目标。
- 看到 `wait` 不应推断成员选择放弃。工作轮达到 30 次模型准入（可通过宿主环境变量 `TEAMHARNESS_GOAL_SLICE_CALLS` 在 `1..=240` 调整）或 15 分钟（`TEAMHARNESS_GOAL_SLICE_SECONDS` `30..=3600`）时也会让出；长时无人值守场景可设 `TEAMHARNESS_GOAL_SLICE_AUTO_CONTINUE=1`（截止前配额耗尽自动转 `continue` 续轮）、`TEAMHARNESS_GOAL_MAX_RENEWALS`（`1..=100`，默认 `3`）、`TEAMHARNESS_GOAL_REVIEW_SECONDS`（`15..=3600`，默认 `300`）与 `TEAMHARNESS_GOAL_REVIEW_ALL=1`（复核到点并行唤醒全部 `wait` 成员且不做指数退避）。查看 `reports` 核对原因。`renewals` 是连续续跑计数，不是累计工作量；定向唤醒、复核等会重置计数。`round` 是成员最高轮次，排查时同时看 `member_rounds`。

## 5. 值班排障顺序

1. **先看是否真的停了。** 核对会话 UUID、Goal ID、`running_dispatches`、排队项和后台工具。`waiting` 表示有待答问题，检查 `questions`，不要用普通消息代替 `/goal answer Q-0001 "答复"`。
2. **再看成员状态。** `wait` 有可能定时复核；仅剩外部依赖时，限时目标跳过常规复核，保留最终复核。无截止时间不保证有定时复核。检查 `next_review_at`，不要从相邻日志的时间间隔反推具体派发。
3. **识别中断和故障。** 单独点名造成的中断会在成员报告中标明原派发编号，未关联新输入时先待命。未知回执、其他原因的丢弃和执行失败不因此自动重放。检查 `dispatch_needs_check` 和产物是否已写入，再决定后续操作。
4. **选择最小干预。** 有新输入优先发带编号的补充；明确暂停的目标由用户决定是否 `/goal resume G-0001`。`blocked` 时先读 `reason`，区分全员耗尽与派发故障。`limit` 不是成功，先保存已有成果并重新确认范围和预算。`completed` 仍应核验交付物。
5. **保留可复查的证据。** 记录会话、目标、成员、派发 ID、时间、消息 ID、状态前后值和工具回执。没有派发 ID 时标注为时间相关，不能把最近一条 `wake` 当作精确归属。分享前脱敏。

### 5.1 宿主退出事件与隐私

以下字段属于 Runtime Host 输出的 JSON 事件，不是新的 HTTP 接口。接入时使用会话 ID、`generation`（执行代次）和 `id`（派发号）共同关联事件。时间 `at` 为宿主记录事件时的 Unix 毫秒值，不能代替派发号，也不是外部操作完成的时间。旧版本缺少这些字段时记为未知，不用当前代次回填历史。

| 事件 | 说明 | 应用显示 |
|---|---|---|
| `pi_outcome` | Worker 的运行回执，失败码在 `reason`；并非数据库结算证明 | 标为回执，不单独计一次派发失败 |
| `finished` | 派发已收尾；可能同时带有 `status` 和 `error` | 有错误时显示“失败，已结束”，不要按成功统计 |
| `needs_check` | 存在待核对记录，`error` 是宿主写入的原因码 | 显示“待人工核对”，不推断工具是否已执行 |

示例：同一会话收到以下两行，只代表一条派发进入待核对状态，不是两起故障：

```jsonl
{"event":"pi_outcome","id":7,"generation":3,"at":1800000000000,"status":"error","reason":"unknown_outcome"}
{"event":"needs_check","id":7,"generation":3,"at":1800000000012,"error":"unknown_outcome"}
```

已收尾失败对应的系统消息用 `payload.dispatch_id` 和 `payload.generation` 关联。没有退出事件时不能把最近一条系统消息自动归给该派发。`control_stop` 本身不证明是用户打断或回收校验失败。Trace 分类与原始原因码应分栏保存。

宿主只转发 `pi_outcome` 的约定字段。原因码只接受 1–64 个小写 ASCII 字母、数字或下划线，非法值替换为 `missing_or_invalid_receipt`。这只做格式约束，不保证合法格式的字符串没有敏感内容。对外分享时只提供经审核的原因码、脱敏会话标识、代次、派发号和时间；不要附带完整上下文、工具参数、原始响应或凭据。出现结果未知时，保留原始记录供授权人员核对，不能用超时、重复派发或直接修改数据库代替核对。

## 6. 升级验收与回退

在隔离会话用非敏感样例核验，不对生产会话注入测试消息。

| 验收场景 | 预期 |
|---|---|
| 两人中一人耗时，另一人请求继续 | 后者在额度内独立续跑 |
| 同一成员参加两个目标，收到一个带编号的补充 | 只关联指定目标；另一个目标不因该补充丢掉确认 |
| 普通目标全员均为外部依赖或已完成，仍有外部依赖 | `idle`，原因指向等待外部条件；不按常规间隔轮询 |
| 目标内私信已读，随后工作轮结束 | 已读消息不再触发一次空跑 |
| 无关联聊天传 `continue` | 回执明确未记录 Goal 意图，目标不凭空续跑 |
| 已关联的普通轮传 `continue` | 符合条件的待命成员在派发成功后续跑一次，其他人不变 |
| 存在 `needs_check` | 不因普通点名、私信或显式续跑申请绕过核对 |

升级需同时更新宿主二进制和配套 Worker，不能只替换提示词。切换前确认所有会话和后台任务空闲，保存数据库快照与旧发布目录；切换后检查首页、每个会话的 `/state` 和 `/permission`，对比权限、并发度和 Goal 状态。若需回退，先停新服务，使用旧的已验证发布目录及原配置启动；不要初始化数据库、重置历史或直接覆盖切换后的新数据。

## 7. 下游仓库接收补丁

本次交付包 `TeamHarness-Goal-Markdown.zip` 内的两个补丁**二选一**。以主仓同一版本的 Runtime、Worker、Web 及锁文件为准；下游保留评测脚本。若双方没有共同提交历史，不要直接合并或覆盖下游配置。以下步骤适用于仓库根目录下有 `teamharness/` 子目录的副本。

- 原始 `f0c4c01`：使用新包里的 `goal-v2.patch`，不要使用旧同名文件。
- `f0c4c01` 已完整应用上一版 `TeamHarness-Goal-V2.zip`：只用 `after-goal-v2.patch`。若已另行修过压缩白名单或 Web 测试，先比对差异，不能强制套用。

在下游仓库**根目录**操作。先核对分支、基线和工作区；如有未提交修改、基线不符或检查失败，先由维护者比对，不强制覆盖。

```sh
git status --short --branch
git rev-parse --short HEAD
PATCH=/绝对路径/goal-v2.patch
git apply --stat "$PATCH"
git apply --check "$PATCH"
```

若 `--check` 报某个 hunk 失败，不要直接 `git apply --reject` 了事：先用 `git apply --reject --stat` 看被拒的是哪些 hunk、逐条比对后再决定。被拒 hunk 若只是把下游已有的改动重复一遍（例如 `main.rs` 的压缩白名单/文案，下游 `f0c4c01` 已自带），可跳过该 hunk 并确认其余文件全部落地（`git diff --stat` 应显示补丁内其余文件全部 modified）；若被拒 hunk 带有实质新逻辑，停下来由维护者合并，不要用 `.rej` 残片拼回。本包两份补丁的 `main.rs` 基线已与各自起点对齐（`goal-v2.patch` 对 `f0c4c01`，`after-goal-v2.patch` 对已完整应用上一版 V2 的 `f0c4c01`），正常应能干净 apply，无需 `--reject`。

补丁只含 Runtime、Worker、Web 代码与测试；**docs 不随补丁**。`docs/tools.md`、`docs/workflow.md`、`README.md` 的说明更新随主仓工作区交付（尚未提交），请按下游文档流程单独同步，不要期待 `git apply` 自动带到下游。

审核通过后再应用，复测并按下游发布流程重建。应用代码不需要增加新工具，也不需要变更原有轮次上限、复核退避或全员耗尽判据。

```sh
git apply "$PATCH"
git diff --check
cargo test --offline --locked --manifest-path teamharness/src/prototypes/team-runtime-host/Cargo.toml -- --test-threads=1
pnpm --dir teamharness/src/interfaces/web install --frozen-lockfile
node --test teamharness/tests/v9-goal-web.test.mjs
pnpm --dir teamharness/src/interfaces/web build
```

更新前后建议保留一份同样的双人导出核对样例，按第 6 节逐项验收。若应用后尚未产生其他修改，可先用 `git apply --reverse --check "$PATCH"` 检查能否反向撤回；有冲突时不要直接重置工作树。
