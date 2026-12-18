# 实战验收批次

题正文、人数、分工和验收条件以 [实战验收题库](../tests/manual-acceptance-cases.md) 为准。此工具只负责隔离、采集和比较；不替代 Agent 执行或用户验收。

## 3.1 联网技能验收

在 Harness 设置的 Skills 区扫描可信目录（默认 `~/.agents/skills`）。每个直接子目录或目录软链接中放 `SKILL.md`，开头用 `---` 围住 `name` 和 `description`，名称与目录一致。Agents 仓库设置默认技能，会话成员可单独选用其中的技能或恢复默认。Pi 的 `skill` 工具只列出已启用技能的名称和简介，调用时才读正文。仅当实际权限为 `full-access` 且有 Bash 和工作区时才提示宿主资源目录，使用该目录而非 `~` 定位脚本。加载说明不会自动执行代码或提升权限。

本地连通性测试：确认 `~/.agents/skills/free-web-search` 和 `free-web-fetch` 两个脚本可信后，运行 `TEAMHARNESS_TEST_WEB_SKILLS=1 node --test tests/rust-pi-workspace-permission.test.mjs`。测试用临时库、模拟供应商和固定命令，仅在该测试子进程开启 full-access，实际搜索公开信息并直连欧盟委员会官网。不设置变量时运行离线权限回归。

正式实战使用独立 `news 3.1 1` 批次，启动前需操作员明确允许联网和 full-access。确认 8765 指向本次空库后，在项目根目录导入两名成员（仅执行一次）：

```sh
node --input-type=module -e 'for (const agent of JSON.parse((await import("node:fs")).readFileSync("configs/news-agents.json", "utf8"))) {
  const response = await fetch("http://127.0.0.1:8765/api/v2/agent-library", {method:"POST", redirect:"error", headers:{"Content-Type":"application/json"}, body:JSON.stringify(agent)});
  if (!response.ok) throw Error(await response.text());
  console.log(agent.id, response.status);
}'
```

创建保存会话，选择本轮工作区、上述两名成员和 `full-access`，绑定后按题库发送非阻塞目标。普通工作区沙箱不能访问宿主脚本或网络；如未获授权，仅验证技能发现与加载，不执行网络题。

## 独立实战服务

实战启动器设置 `TEAMHARNESS_ACCEPTANCE=1`，本实例新建的每个目标均默认非阻塞。提交原题时使用 `/goal @成员 目标文本 --non-blocking`，并核验目标的 `non_blocking` 为 `true`。遇到用户裁决时在现有权限内继续，不放宽沙箱、不掩盖运行故障或绕过轮次上限。

在 TeamHarness 工程根运行，需先准备锁定的 Node 依赖、Web 静态导出和本机模型配置。实战服务独占 `8765`；启动前确认没有旧服务占用该端口，不另起第二个测试端口。

```sh
node scripts/build-cutover-package.mjs --release --out tmp/cutover-package
node scripts/verify-cutover-package.mjs --out tmp/cutover-package
screen -dmS teamharness-acceptance node scripts/acceptance-run.mjs smoke 2.1 1
export HARNESS_RUST_HTTP_ORIGIN=http://127.0.0.1:8765
```

启动器先探测 `8765`，确认连接被拒绝才自动 `prepare`；已有响应或无法核验时不会创建轮次。实际监听仍由 Rust 服务负责。实验记录统一存放在 `tmp/acceptance-campaigns/<批次>/<题号>/<轮次>/`。每轮的 `work/` 从空目录开始，`runtime/` 保存该轮的新数据库、测试配置、服务日志和 `observations.ndjson`。打开 `8765` 即可操作。原配置只读，模型凭据继续使用既有引用或环境变量；不复制旧数据库或凭据文件。沙箱模式仍按会话权限执行，不启用宿主 `full-access`。

排查超时时可单独设置 `HARNESS_ACCEPTANCE_TIMEOUT_MS`，只覆盖该轮生成的模型配置。流式模型请求按有效输出间隔计时，无输出达到 `timeout_ms` 即超时，总时长最多为该值的三倍。对比时记录是否使用过覆盖，不把放宽期限视为修复供应商故障。

做协议对照时，可在启动该轮前设置 `HARNESS_ACCEPTANCE_PROVIDER_API=baizhi=openai-responses`。等号左侧是 `providers` 中已有的供应商键，右侧可选 `openai-responses` 或 `openai-chat-completions`。只改新轮的配置副本；同一供应商下所有模型继承该协议，公共配置和旧轮不变。启动记录和对照快照保存供应商键与启动时协议，不保存端点或凭据。旧轮没有这项记录时不推断其协议；运行期手动改档也不会重写启动记录。

1. 在测试实例添加本题成员、创建保存会话，选择本轮 `work/`，绑定后再提交原题。测试配置启用 `high` 思考。监控每两分钟记录主聊天事件、任务、目标和工具／运行失败码；Agent 进度从摘要接口获取，每次最多记录最新派发的 24 条条目元数据。监控不读取原始 transcript；在 Agent 视图查看服务实际收到的思考、回复与工具调用。`awaiting_bind` 表示仍未绑定；用 `tail -f tmp/acceptance-campaigns/smoke/2.1/1/runtime/observations.ndjson` 查看，另看同目录 `service.log` 排查服务侧错误。
2. `run_lifecycle` 记录每个 Agent 的运行开始及终止（完成、失败或取消）时间；即使两次采样之间都已结束，也可据此核对并行。主动停止不是异常，未知结果等非预期取消会告警。遇到运行失败、待核对派发或 Goal 阻塞／达到轮次上限，监控也会记录异常，不用全局 `/stop` 打断并发 Goal。若要重启，先停止本轮仍在运行的派发并确认静止，再运行 `snapshot`。修复并重建后，向启动输出中的 `supervisor_pid` 发送 `SIGTERM`，确认本轮监听已退出，再用相同命令启动下一轮。新服务只挂载新库和空 `work/`，不会加载旧会话；旧轮完整数据库、产物和日志原地保留，可用 `compare` 对比同题轮次。监控不会自动判题、重派或修改代码。
3. 若服务崩溃、无法取一致快照，不伪造快照也不覆盖该轮；保留该轮 `runtime/` 与 `work/`，换一个批次名从第 1 轮继续。此时暂不能用同批次 `compare` 比较崩溃轮。

用 `HARNESS_ACCEPTANCE_PACKAGE` 选择独立 release 包，用 `HARNESS_ACCEPTANCE_WEB_DIR` 选择独立 Web 导出，不替换现有服务的产物。启动器在准备轮次前核对二进制和冻结 worker 树的哈希；Pi 派发、预检、上下文 worker 都从包内启动，不回退到工作树或上级目录的 Node 模块。Web 导出复制到该轮的 `runtime/web/` 后再启动，复制期间内容变化即拒绝启动。监控 `ready` 记录 worker 树和 Web 静态树的 SHA-256。旧包没有冻结运行时，需要重建。Web 构建设置 `HARNESS_ACCEPTANCE_WEB_BUILD=1` 时导出到 `src/interfaces/web/.next/acceptance-export`。

Agent 视图由 Pi 的消息与工具事件驱动，浏览器通过 SSE 接收更新。思考只显示供应商实际返回的字段；AI 正文保留原格式，工具卡显示脱敏参数、执行状态和有界的实际文本回执。监控视图仅提供状态和允许公开的错误码，不返回正文。点对点消息标明发送方和接收方。旧轮没有采集过的模型输出不会回填。

会话绑定仍有效但主状态读取失败时，采样写入 `state: null` 和 `state_error`，继续采集轨迹和 Agent 摘要；不会把状态不可用当作空闲。`queued_by_member` 将待领取的 Goal 续跑、私信与其他派发分开计数，不记录队列正文；无法归属的仍计入 `queued_unattributed`。手动 `status` 和 `snapshot` 仍要求主状态可用。`snapshot` 在状态和产物采集前后核对轨迹尾游标，即使两次状态摘要相同，只要期间出现新轨迹或游标无法核验，就不会发布快照。快照记录 `trace_cursor`，但不复制工具正文。

同一派发、同一条目序号的思考或回复若仍在流式增长，可通过 `text_bytes` 看到已保存的 UTF-8 字节数增长。旧服务可能省略该字段；缺失或字节数未变都不能单独判定卡住。

`running_dispatches` 从当前领取记录提供成员、派发编号和类型，可区分“Goal 续跑已排队”和“当前执行槽仍被私信或另一条续跑占用”。不采集派发上下文；旧服务或无效明细显示为 `null`，不改动既有运行状态和封存规则。

`trace_failures` 记录工具名称和允许公开的错误分类，不记录参数或输出。Bash 非零退出记为 `exec_failed`；编辑旧文本未精确匹配一次记为 `edit_mismatch`，不改动文件。工具失败本身不代表派发或 Goal 失败。

`anomaly_detected` 区分新读到的运行失败轨迹和持续存在的状态异常。运行轨迹随游标单次采集；未变化的状态异常不重复告警。状态读取失败不视为异常已解除；成功采样确认异常消失后，再次出现才重新告警。

Pi 到 Rust 的记录帧使用独立缓冲，不占工具和控制回执的队列。同一派发、同一序号的增量快照只保留最新一份；每个工作器最多积压 16 MiB，超限只淘汰尚未入库的最早快照。正常退出或转入后台前先将已接收的记录写入原派发；过期代次和无效认领不能追加记录。

Agent 视角 SSE 每连接最多保留一个待发送帧，分批非阻塞写入。同一采样周期、同一个会话与 Agent 的订阅共享一次快照查询和编码，各连接独立推进写偏移。读端暂时放慢时先发完当前帧，再取最新快照；持续不能写入时释放连接。验收大快照应暂停读端再恢复，核对同一连接上的帧完整性，不能只检查小帧或新连接。

浏览器使用 `?stream=delta`：首次连接和重连先发完整快照。后续仅当差量帧更小时发送 `patch`，否则仍发完整快照；浏览器恢复原始 JSON 后再渲染，校验失败关闭流并取普通快照。不带该参数的 SSE 和普通 GET 继续返回完整快照。

「查看较早运行记录」把较早记录补在同一条实时流前面。点击主对话中的成员名称只滚动并高亮对应位置，不切换视图；滚动到底部恢复自动跟随。主对话和成员视角的点对点消息均可展开查看正文、回复引用和要点。

`open_tool_steps` 列出已采到开始、尚未采到对应结束事件的工具步骤。它跨采样保留，只记录工具名、Agent、运行标识和起始时间等元数据；轨迹补采中或读取失败时，不把它当作进程仍然存活或已超时的证明。

`slow_tool_steps` 仅在轨迹已配对到结束时记录耗时至少 60 秒的工具步骤，包含起止游标、时间和结束类型，不含参数或输出。慢调用不等于超时，也不单独触发异常。
当一轮采样已追完轨迹、但工具已开始至少 60 秒且尚无终态时，`slow_tool_steps_open` 对该步骤记录一次当前耗时；之后的终态仍由 `slow_tool_steps` 单独记录。轨迹读取失败或尚未追完时不判断工具是否仍在运行。

异步工具在宿主登记任务时记录开始，在正式结果落库时记录完成或失败。接单回执不是终态；即使发起的 Agent 派发已经结束，工具终态仍归属于原运行和步骤。

启动器等待绑定时轮询本轮的本地绑定文件，不重复请求服务；绑定后立即做首次会话采样，再按两分钟间隔采样。

封存后向启动器发送停止信号时，启动器先取消定时采样，再沿上一次轨迹游标补采尾部，最后停服务。补采最多等待五秒；如有错误或未追完，写 `final_sample_incomplete`，原始数据库仍留在旧轮目录。终止前补采不替代操作者对空闲状态和快照的核验。

`review_waits` 记录仍阻塞成员派发的旧式核查等待（成员、核查编号和截止时间）。`stop_working` 登记的事项和核查订阅列在 `background_waits`，只记录成员、派发编号、类型和截止时间。旧定时等待到期才可续跑，事项或核查等待可能提前就绪；就绪后仍可能排队。旧服务未提供明细时记为 `null`，封存仍以两项后台活动计数为准。

产物测试与 Harness 故障分开记。Agent 尚在开发时，可以独立执行其复核脚本，把失败用例用**不含 `@` 点名**的普通聊天回传，不代写产物、不扩大 Agent 权限。`@Agent` 会打断对应成员，点名全员会暂停当前 Goal。执行生成的脚本时使用隔离运行环境：无凭据、无外网、工作区只读，日志写在 `runtime/`；活动轮次记录被测文件校验和，避免把中途发生变更的结果当成最终证据。Agent 报告完成后，仍按原题验收，不将复核脚本自行添加的更严条件当成题面要求。

## 轮次命令

独立启动器已经建好工作区时，跳过手动 `prepare`。下面以同一个隔离实例为例：

```sh
export HARNESS_RUST_HTTP_ORIGIN=http://127.0.0.1:8765
node src/interfaces/cli/main.mjs acceptance prepare smoke 2.1 1
```

1. `prepare` 在 `tmp/acceptance-campaigns/smoke/2.1/1/work` 创建空工作区。批次名只允许小写字母、数字和连字符，轮次从 1 连续递增。同一 Case 的上一轮未生成快照时，不能开始下一轮。
2. 复用已有浏览器标签，按题库人数新建**保存会话**，选择上一步返回的绝对工作区。在提交任务前绑定会话 UUID：

   ```sh
   node src/interfaces/cli/main.mjs acceptance bind smoke 2.1 1 SESSION_UUID
   node src/interfaces/cli/main.mjs acceptance status smoke 2.1 1
   ```

3. 用原题和原分工启动测试。工具不限制磁盘题的授权读取范围；工作区只用于会话归属与产物隔离，不能当成访问授权。磁盘题不应执行删除或读取无关私人文件正文。游戏题只写本轮工作区。
4. 结束或失败后，确认没有正在执行的成员、未结算的异步工具或尚未投递的后台等待，再保存快照。失败现场的排队数和待核对派发可以保留，快照不会重放或处置它们。工具两次读取状态并检查产物读取期间未变动；不要同时操作旧会话或从外部写入工作区。缺失的后台活动计数记为 `null`，无其他活跃证据时状态为 `unknown` 而非 `idle`；自动封存要求服务明确报告两项计数均为零。旧轮已保存的证据仍可比较。

   ```sh
   node src/interfaces/cli/main.mjs acceptance snapshot smoke 2.1 1
   node src/interfaces/cli/main.mjs acceptance prepare smoke 2.1 2
   # 新建、绑定、执行并保存第 2 轮快照后：
   node src/interfaces/cli/main.mjs acceptance compare smoke 2.1 1 2
   ```

`status`、`compare` 不写本地文件；`bind`、`snapshot` 独占发布本轮记录，不覆盖已有记录。这些轮次命令对服务只使用回环 HTTP GET，不启动服务、不派发模型、不归档或删除数据库会话。隔离是保留旧会话和工作区、为新轮另建空工作区，不复制旧产物。

快照保存任务／事项 ID 与状态、Goal 状态与轮次、排队数、未结算异步工具与后台等待的计数、待核对原因、最近流水中的结构化错误码，以及产物相对路径、字节数和 SHA-256；不保存模型响应正文、Goal 自由文本原因或文件内容。不跟随符号链接且不读取有多个硬链接的文件。流水条数只代表正式 API 的近期窗口，不代表会话总量。`phase: background` 表示没有当前派发或待核对项，但还有异步工具或后台等待未结束；`idle` 不意味着任务已结束或验收通过，`acceptance_verdict` 始终为 `not_assessed`。`compare` 按路径列出新增、缺失和内容变化，并列出两轮的 release 清单、worker 与 Web 指纹（旧轮次为 `null`），不自动判题。

产物清单跳过工作区根的 `.teamharness/bash-runtime/` 真目录；它存放受限 Bash 默认生成的 HOME 缓存和临时文件，仍原地保留以供排查。同名交付目录不受影响，已归档的旧轮仍按当时的清单比较。
