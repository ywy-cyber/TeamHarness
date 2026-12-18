# 历史：开发记录（各阶段结果，不作为操作指南）

## 2026-12-17 · 第 25 轮模型预算与自动压缩

统一 Rust、Pi 和 Web 的默认预算为窗口 1,048,576、单次输出上限 131,072；Luna 显式配置相同值、保留中等思考强度，百智云接受 131,072 输出上限的流式请求。现役 Pi 在接近阈值时压缩当前派发的可摘要历史，供应商报上下文溢出时至多恢复一次；近期工具配对和原始聊天、工具记录不变，不能安全缩小时明确失败。冻结制品用模拟网关注入溢出后成功摘要、继续调用工具并回写检查点；第 25 轮真实运行未触发压缩阈值。

第 24 轮按游标 `334` 封存 5 项产物，末次采样同游标。第 25 轮沿用 `8765`、新库空工作区和两位 Luna 成员继续原题。真实 Chrome 核对两张 Agent 卡片均显示自动压缩已启用、窗口、单次输出上限和最近输入。切轮后的补测确认显式 `max_context_chars` 仍应约束自动压缩，补丁留待下一次安全切轮加载，不打断现役派发。

最终工作树 Node 全量 173 项、Rust HTTP 31 项和宿主 55 项通过；补丁候选发布包 38 项校验及冻结端到端验证通过，Web 建置、类型检查和定向 lint 通过。

## 2026-12-17 · 第 24 轮切换 GPT-6 Luna

百智云模型目录确认 `gpt-6-luna` 可用，Responses 中等思考探针返回 HTTP 200 并完成。新增模型配置，移除实战启动器无条件改写 `high` 的逻辑，验收和监控定向回归 19 项通过。第 23 轮停在 HTTP 402 待核对状态，按游标 `54` 封存 3 项产物，停机末采样同游标，旧库和诊断证据保留。第 24 轮在 `8765` 以新库和空工作区重跑原题，GameBuild 和 GameReview 都使用 GPT-6 Luna，运行配置编码均为 `reasoning.effort=medium`。两条派发相隔 3 ms 启动，两位均已成功调用工具，继续监控。

## 2026-12-17 · 第 21 轮 Agent 工具回执核对

实战轨迹推进至 `468`，两位成员仍在原 Goal 的派发 `1/2`，没有运行级失败或待核对派发。`162` 的 `read` 参数错误可以从 Agent 历史游标翻到，未丢失。`230` 附近 Bash 的 `xcrun_db` 警告在不放宽权限的隔离宿主上可重现，但 `python3` 仍退出 `0`；该次实战 Bash 的退出 `1` 同时有独立的棋规断言失败，不把产物错误当成 Harness 故障。

补强 SSE 与持久化回归：同一模型响应发出三次 `read`，中间一次参数无效。第 21 轮的旧冻结包在 SSE 上三个调用编号均缺失；新版冻结包和工作台差量重建验证三条回执按编号分别配对为成功、参数错误、成功，连同监控共 14 项通过。第 21 轮仍活跃，未停服或清空；新版尚未切到 `8765`。

再次直连双成员全量与差量 SSE，GameBuild 的 8 个快照、GameReview 的 7 个快照均能逐字节对应。GameBuild 在轨迹 `559` 正常进入定时等待，收件游标提交至 `15`，十条已读私信派发均未领取就已结算。定时器到期后只新增续跑 `20`，排在正在执行的 GameBuild 私信派发 `18` 后，未抢占。

轨迹 `590` 的事项申请证据为 2086 个 UTF-8 字节，超过 2048 上限；原动作和 `wait_for_review=false` 都正确，但旧回执只给通用动作提示。Agent 缩短证据后同时省略了等待标志，走入默认阻塞式核查。新回执针对超限提示实际字节数、上限和缩短证据的方法，明确其他参数无需修改；宿主校验、核查和调度语义不变。

第 21 轮中，GameBuild 核查在 `621` 正常结束，GameReview 的核查通知派发在 `622` 启动，GameBuild 的私信派发在 `639` 结束后定时续跑在 `640` 启动。会话静止后按游标 `674` 封存 54 个文件，停止前补采也到 `674`；保留原库、工作区和日志。新 release 校验 38 项、冻结回归 23 项通过。

第 22 轮在同一端口 `8765` 从只有默认会话的新库和空工作区启动，以 Responses 重跑原题。两位 Agent 的派发在轨迹 `1/2` 启动，相隔 2 ms。Chrome 的 GameReview 视角出现了模型返回的思考、点对点标签和 14 对带编号的工具调用／回执；漏填 `targets` 的 `#7` 明确显示失败，补齐后调用成功。证据字节超限的新回执已部署并通过双协议冻结回归，但本轮尚未实际触发。

第 22 轮后续：GameReview 在 `47` 让出执行槽等待定时器，到期后仅领取续跑 `7`（轨迹 `58`，截止后 11 ms），落库结果为 `timer`。同时 GameBuild 的原 Goal 派发仍在执行。

另在同端口、独立只读会话和独立工作区用真实 Responses 模型触发超限：模型实际传入 2067 字节，新回执准确报告 2067/2048。模型在同一派发缩短证据并保留 `wait_for_review=false`，库中只创建一条核查，随后通过，探针在轨迹 `38` 静止。主轮次未收到探针消息。双协议冻结回归补入申请方的超限重试，连同工具提示测试 9 项通过。

独立只读异步探针中，原派发在轨迹 `5` 正常结束，20 秒定时作业 `1-1` 在 `6` 结算，`7` 唤醒新派发。回执确实送达，模型却没有按原指令回报。旧冻结包的供应商回环确认：前台提交聊天游标后，专用异步续跑的输入缺少发起消息。新版从同会话、同成员、同代次的作业来源精确恢复一条已经读过的用户消息作背景，不倒退游标，不改变 tool 回执。冻结回归 21 项、发布包校验 38 项通过；第 22 轮仍活跃，新版未部署到 `8765`。

第 22 轮中，GameBuild 的定时续跑 `17` 在截止后 4 ms 启动（轨迹 `494`），只领取一次，`509` 正常结束；两位成员均将 Goal 标记完成。后续私信中样本 `551` 是 `shasum` 对不存在路径的非零退出，不是宿主失败。工作树全量 Node 回归 170 项通过，补入异步来源隔离断言后的定向回归 22 项通过。

## 2026-12-17 · 第 23 轮异步回执与缓存实测

第 22 轮按轨迹 `642` 封存 28 项，保留数据库、会话记录、日志和工作区。第 23 轮在 `8765` 从新库和空工作区启动，原 Goal 两条派发相隔 2 ms。在独立只读会话重放旧版异步探针：前台在 `5` 结束，作业 `1-1` 在 `6` 结算，`7` 唤醒独立派发；真实模型收到一次回执，广播一次 `ASYNC-22-DELIVERED`，随后于 `12` 正常结束。主会话后来停在游标 `54`，两条待核对派发记录供应商 HTTP 402；缓存探针期间同一配置已能取得 HTTP 200，未自动恢复主 Goal。

百智云 `deepseek-flash` 流式 Responses 使用现役配置及 TeamHarness 请求编码器实测：新前缀 `0/4235`、原请求字节级重发 `4096/4235`、只改末尾 `4096/4235`、改开头 `0/4233`（缓存／总输入）。网关调用记录分别显示 `0.0%`、`96.7%`、`96.7%`、`0.0%`。其中命中请求的列表「输入」列是未缓存的 `139`，不是总输入。网关原始用量和对应调用记录保存在第 23 轮 `runtime/cache-probe.3wO6qL/`，未重启或改动运行代码。

补测真实 Harness：从现役 `8765` 新建独立只读会话，使用 GameReview 连续发起三次普通聊天派发，每次实际执行 `read` 再 `stop_working`，轨迹 `1–18`。在网关详情按测试消息与 `read` 回执定位六条真实流式 Responses 请求；按派发分组的缓存命中为 `0/8950 → 8652/9020`、`5068/5407 → 5068/5477`、`5068/5407 → 5068/5477`（缓存／总输入；缓存数由总输入减列表未缓存输入）。后两次派发只携带各自新消息，首轮长输入未续入；代码按已读游标只预装新消息。高命中不代表历史上下文被保留，亦未覆盖压缩或 Goal 续跑。六条证据见 `runtime/harness-cache.Ms5mon/`（第 23 轮），未重启，未改主 Goal。

## 2026-12-17 · 第 20 轮双 Agent 并行实测

第 19 轮两条验证 Goal 完成且两项后台活动计数为零。按轨迹游标 `18` 封存，终止补采追到同一游标，旧会话库和工作区原地保留。第 20 轮使用已校验的新制品、空工作区和仅含默认会话的新库，在原端口 `8765` 重建两个 Agent，使用 Responses 提交小游戏原题。两条 Goal 派发在轨迹 `1/2` 启动，相隔 2 ms；两位成员的 SSE 都收到完整首帧及可解码的差量帧，恢复后的记录包含思考、工具调用和回执。

轨迹 `27` 是 `send_message_to_team_member` 漏填 `targets`，校验正确拒绝，补齐后发送成功，不是运行级失败。补充工具声明说明单发也须显式传收件人数组，不按任务或正文推断。双协议工具回环与监控合计 23 项通过；改动留待下轮加载，未打断正在并行的第 20 轮。

追加同时采集两位成员的全量和差量 SSE：每位各有 3 个差量帧重建后与对应全量帧逐字节一致。各取一个样本，GameBuild 为 164120→367 字节，GameReview 为 177254→216 字节。常驻采样从轨迹 `48` 追到 `86`，记录 Bash 失败 `54/58`；两次均是硬编码宿主 `/tmp` 后被工作区沙箱拒绝，随后有成功 Bash 回执，未改权限或重启。包含私信工具说明的下一轮候选已构建，制品校验 38 项、冻结制品回放和监控 24 项通过。

继续巡检：常驻采样追到 `176`，记录轨迹 `150` 的 Bash 退出 `7`；回执证实是工作区沙箱拒绝游戏服务监听 `18080`（`listen EPERM`），并非 Harness 超时或服务崩溃。用只读、断网、空环境独立复跑 Agent 的四项 UI 模拟测试，前后文件指纹一致，全部通过；证据原地保存在第 20 轮 `runtime/independent-ui.ZDXDoW/`。这不代表真实浏览器通过。至轨迹 `178` 两条 Goal 派发仍并行，无运行级失败或待核对派发，不中断。

只读对照第 20 轮队列与收件箱：派发 `1/2` 仍被领取，双方各三条私信后备派发排队，持久收件游标尚未提交；不把暂时排队判作重复派发。双协议真实 Pi 回环新增断言，验证进行中收到的回复在提交游标后只收尾后备派发、不领取；原运行已结束时必须领取后备派发。冻结候选与监控合跑 24 项通过。现场轨迹 `198` 的 Bash 退出 `1` 是测试脚本中的非法静态 `import` 语法，不是沙箱或供应商错误；后续轨迹推进至 `205`，未重启。

在真实 Chrome 打开第 20 轮保存会话及两个 Agent 视图：两个视图均显示思考、工具调用与实收回执，GameReview 另外显示 AI 原文。12 秒内 GameReview 页面记录行数从 169 增至 174，无告警，手动重连仍用 `stream=delta`。常驻采样在轨迹 `219` 先报 Bash 步骤 `205` 已开约 100 秒；正式轨迹 `220` 以 `tool_timeout` 收尾，用时 120.027 秒，随后同一派发仍有成功工具回执。轨迹 `228` 则是四项游戏测试断言失败，保留 `exec_failed`，不归为 Harness 超时。至轨迹 `256` 未打断运行。

第 20 轮常驻监控继续采到轨迹 `447`，两位成员仍分别领取 Goal 派发 `1/2`，无待核对项。复盘第 18 轮发现采样游标跨过运行失败 `486` 后，同一聊天错误和阻塞 Goal 各被重复告警。修正为按游标报告一次性运行事件、按状态持续性消重；暂时读不到状态不解锁告警。只读回放第 18 轮原始采样和轨迹，三类报告次数由 `2/1/2` 降为 `1/1/1`，保留真实运行失败。此次不重启第 20 轮；新版采样器留待下一轮加载。

第 20 轮同端口旁路运行新版采样器，三次只读轮询追到 `511`，两位成员均在运行，没有待核对项或采样错误。另用隔离服务将 emoji 放在 `read` 工具回执的 `32768` UTF-16 截断边界：旧版产生孤立代理项，Rust 拒绝记录帧，Pi 写管道报 `EPIPE`，派发未正常收尾。修复后保留完整字符前缀，不改变模型收到的原始读取结果，后续停止工具回执正常入档。源码回归 24 项、冻结 release 回放 14 项、制品校验 38 项通过；现役轮次未停机。

第 20 轮新增 Bash 失败 `521` 来自游戏的 AI 胜率断言，未升格为 Harness 故障。隔离复现另一条运行链：持有测试库写锁时突发发送 360 个流式记录帧（180 个序号），旧宿主只留 16 条记录，工具诊断丢失，派发被置为 `needs_check: missing_or_invalid_receipt`。现将记录放到独立有界缓冲，同序号只写最新快照，宿主处理完已接收的控制帧和记录才确认收尾。新版在普通退出和异步后台分离两种路径都保存全部 180 条最终记录，并完整记录工具和运行终态；冻结 release 对应回归 17 项、制品校验 38 项通过。

实战轨迹 `605` 确认 GameBuild 的首个 Goal 派发正常结束并进入定时等待，收件游标提交至 `17`；十条已读私信后备派发直接结算，均未领取。轨迹 `616` 开始独立处理新私信，GameReview 的原 Goal 派发仍运行，没有待核对项。两位未同时静止，本轮不封存、不重启。全量 Node 回归 168 项、Rust 宿主 55 项通过。

## 2026-12-17 · 第 18 轮 Goal 续跑闭环与活动派发明细

GameReview 的独立续跑 `9` 在轨迹 `709` 结束，目标续跑 `10` 在 `710` 启动，相隔 3 ms；`713` 正常结束，库中保留 `timer` 回执和 Goal 确认。两个派发各只领取一次，又各自显式登记了新的定时等待；后续等待不是旧回执重复投递。GameBuild 的私信派发还在继续，未封存或重启。

旧状态只能区分排队类型，不能分辨哪个派发正在占用执行槽。现在由同一批当前已领取记录投影 `running` 和 `running_dispatches`，监控仅保留成员、派发编号和白名单类型，旧服务或无效明细显示 `null`。旧制品复现缺失，当前冻结制品回归 34 项、制品校验 38 项、Rust HTTP 30 项通过。

## 2026-12-17 · 第 18 轮复现供应商诊断合并

GameBuild 主派发在轨迹 `486` 以 `provider_error` 结束，`G-0001` 阻塞；下一条私信派发在 `487` 被正常领取。轨迹和会话流水都只记录通用错误，不能追认上游根因。冻结旧制品复现不完整流被合并为通用错误；新版把连接中断、协议输出错误与响应内显式失败分开记录，不保留响应正文，不执行半截工具，不改变失败后的调度。供应商和采样回归 38 项、宿主 Rust 55 项、冻结制品回环 4 项及制品校验 38 项通过。

第 18 轮当前私信仍占用 GameReview 执行槽，两条定时续跑继续排队。保留该轮和采样进程，暂不切换诊断新版；待旧轮能安全封存后，用新库和空工作区验证下一轮。

补做 Responses 端到端故障注入：三个派发先各提交一次广播工具，再分别断开连接、省略流终态、返回 `response.failed`。旧制品的 Rust HTTP 轨迹及采样都只返回 `provider_error`；新版冻结制品输出三个不同的固定分类，三个派发均收尾，没有重跑广播或执行半截调用，供应商错误详情未进入状态或采样。冻结制品与监控合跑 27 项、工作树全量 Node 168 项通过。

实战中 GameReview 的私信派发 `8` 在轨迹 `565` 结束，带 `timer` 回执的独立续跑 `9` 在 `566` 启动，相隔 10 ms。Goal 续跑 `10` 仍排队，保留现场等待其实际领取。

## 2026-12-17 · 第 18 轮并行 Goal 与双定时续跑

GameReview 在 `G-0002` 等待期间运行并完成 `G-0003`，GameBuild 的 `G-0001` 派发仍在执行。只读会话库确认独立等待 `4` 和 Goal 等待 `5` 到期后各产生一条带 `timer` 回执的派发（`9`、`10`），均排在仍被领取的私信派发 `8` 后。补入组合回归，校验不抢占、各自只入队一次且当前派发结束后均能领取；宿主 Rust 55 项通过。

`8765`、宿主和常驻采样均存活，实时轨迹推进到 `468`，未出现运行级失败或待核对派发。监控记录到 Bash 非零退出，另一次私信调用漏填 `targets`，GameReview 补齐后发送成功。本轮继续观察两条定时续跑的实际领取及回填，不为上述失败重启。

## 2026-12-17 · 修正事项工具提示，封存第 16 轮并启动第 17 轮

第 16 轮实测 `team_event list` 带 `event_id` 被宿主拒绝，旧回执只报“工具请求失败”。现向模型区分单条 `get` / `update` 的 `event_id` 与列表的 `parent_event_id`，拒绝时给出纠正路径，不改变宿主校验。目标用例先失败，后用冻结 release 验证模型收到纠正提示并成功列出计划；相关回归 28 项、制品 38 项校验通过。另记录 `view read(ref_id=…)` 的参数拒绝，尚未修改相关契约。

GameBuild 的定时等待到期后 32 ms 启动同一 Goal 的续跑（轨迹 `579`），在 `608` 正常结束，两位成员均报告完成。第 16 轮封存 37 个产物指纹及游标 `608`，有序停机末采样到同一游标，旧库和工作区原地保留。第 17 轮沿用 `8765`、同一 Web 指纹和 Responses 供应商，新建库、空工作区及新会话，只重建两位成员并重提原任务。两条真实派发相隔 2 ms；至轨迹 `18` 两位均有成功工具回执，监控已记录等待明细，两条 Agent 摘要也均返回 `text_bytes`。定时监控继续运行。

## 2026-12-17 · 后台等待明细与到期续跑

第 16 轮的旧监控只报等待总数，定位 GameBuild 的定时等待与 GameReview 的核查等待需要只读查询会话库。状态 API 与验收摘要现在从同一批活跃记录提供成员、派发编号、类型和截止时间，不采集标签、订阅对象编号或结果；旧服务无明细记为 `null`，不改封存门槛。旧制品复现缺失，新 release 38 项校验、28 项定向回归与 Rust HTTP 29 项通过。

并行 Goal 测试复现 SQLite 夹具同名后误删 (`AlreadyExists`、`SQLite status 14`)；加入进程内原子序号，且仅在独占创建成功后注册清理。12 线程连续十轮通过，宿主 Rust 54 项通过。实战轨迹推进到 `526`：GameBuild 等待中接起新的私信派发 `13`；GameReview 核查未出结果，到期后派发 `15` 以 `timeout` 回填并续跑，轨迹 `504` 比截止晚 9 ms，未报运行失败。GameBuild 的定时等待还未到期，保留原实例继续观察，未切换实战制品。

## 2026-12-17 · 第 16 轮复核私信唤醒合并

GameBuild 在轨迹 `407` 正常结束首个派发并进入 Goal 的定时等待。只读会话库确认收件游标从 `0` 提交至 `12`；私信 `3/6/9/10/12` 对应的五条后备派发全部正常收尾且从未被领取，没有为已读私信重复调用模型。`04:08:47` 的定时采样推进到 `410`，GameReview 仍执行首个派发，五条属于它的后备派发仍在排队，监控另计一个后台等待。新版冻结制品的双协议私信与异步回执、收件游标合并共五项通过；定时等待的到期续跑仍待实战观察。

## 2026-12-17 · 第 16 轮复核三次 Bash 非零退出

确认 `8765` 的服务和定时采样均存活，实时轨迹从 `309` 推进到 `378`，两位成员仍并行。核对 GameReview 的工具调用与回执：轨迹 `208`、`336`、`372` 的退出码均为 `1`，相应命令末尾读取了当时不存在的 `README.md`，且重定向了标准错误；未发现 Bash 超时或运行级失败。另一条 Bash `339→362` 耗时 101.840 秒后正常完成，下一次采样正确配对终态。监控及 Bash 定向回归 23 项通过；继续监控本轮，不把产物检查失败当作 Harness 故障重启。

## 2026-12-17 · 复现实战监控漏报同一条目的流式增长

第 16 轮 GameReview 的派发 `2`、转录序号 `58` 未变化，思考正文由 148 增至 274 字节，但两次监控摘要完全相同。现由 Rust 摘要接口提供思考和回复的 `text_bytes`，监控只保留数值，不采集正文、工具参数或输出。退回旧服务的摘要仍可读取；字节数未变也不能单独判定卡住。定向 Node 回归 28 项、Rust HTTP 29 项通过。

第 16 轮仍挂载原制品；截至轨迹 `134` 两位成员仍并行，没有运行级失败或待核对派发。两次 Bash 失败确认是按设计拒绝宿主 `/tmp`；GameBuild 随后两次改用 `$TMPDIR` 并成功。新版监控待下一轮加载，本轮继续观察，不因监控字段变更截断原实战。

补做制品级对照：同一集成测试在第 16 轮的旧制品上因缺少 `text_bytes` 失败；在新版 release 的冻结运行时上，四种协议和收件人状态组合都通过。测试更新同一条目中的 UTF-8 文本，再经真实 Rust HTTP 与采样器验证序号不变、字节数增加、正文未进入采样。制品回归共 21 项通过，未改动实战库。

## 2026-12-17 · 补齐沙箱路径提示，启动第 16 轮

第 15 轮的 Agent transcript 显示，两位成员都曾向宿主 `/tmp` 写脚本并收到沙箱拒绝。GameBuild 的两次文件写入也只得到 `path: 工具请求失败`。现将 Bash 的临时目录用法写入模型可见的工具说明，并为 `read`、`write`、`edit` 声明工作区相对路径、在路径拒绝时返回修正方向；执行权限不变。目标用例先失败，修改后专项目录 34 项回归及 release 38 项校验通过。

有序停止第 15 轮两条派发，队列和后台状态归零，封存 44 个产物指纹及轨迹游标 `296`；停机补采到同一游标。第 16 轮沿用同一 `8765`、Web 指纹、Responses 供应商和原题，换新库和空工作区，只重建两位成员角色和原始用户命令。两条真实模型派发相隔 1 ms 启动，至轨迹 `30` 无运行级失败。轮次继续监控；尚不据此宣称模型不再硬编码宿主 `/tmp`。

第 16 轮并行读取每个 Agent 的全量与差量 SSE：GameBuild 44 帧、GameReview 32 帧均重建为逐字节相同的全量快照。匹配样本分别从 121778 降到 537 字节、90470 降到 712 字节（仅帧正文）。轨迹至 `78` 已有 15 次 Bash 成功，无工具失败、运行失败或待核对派发；尚未观察到 Agent 显式使用 `$TMPDIR`。此外回收了早期回归因旧配置遗留在 `53017` 的 HTTPS 夹具，只结束已确认的旧测试进程，不动记录或 `8765` 服务；现行工作区和监控测试 12/12 正常结束。

## 2026-12-17 · 在原端口启动第 15 轮 Responses 实战

第 14 轮整轮报告齐全并推进至第 2 个 Goal 轮次后，有序停止派发 `15/16`。确认前台、队列及两类后台活动归零，保存游标 `538`、31 个产物指纹的快照；停机补采也到 `538`，无缺尾告警。未将被停止的第 2 个 Goal 轮次记为通过。

确认旧实例退出后，在 `8765` 挂载第 15 轮新库、空工作区和新版 Web。旧轮会话和产物原地保留。仅本轮供应商副本使用 `baizhi=openai-responses`，验证启动记录与期望一致；保留原始任务、Goal、两位成员定义和工作区档。两位成员的 `run_started` 相差 2 ms，均已成功调用 Bash，也观察到点对点和台账工具。新版正式工作台已在 Chrome 打开，Agent 视角显示模型思考、调用和回执。继续监控第 15 轮；这次 Web 和 worker 也有变化，不作为仅协议不同的性能 A/B。

真实 Responses 轮的两条 Agent SSE 均从全量首帧继续收到可重建的差量；24 秒内 GameBuild 观察到 45 次思考前缀增长，GameReview 观察到 2 次。到轨迹 `47` 未发现运行失败，后台监控继续运行。

## 2026-12-17 · 在实战流上验证历史页与后台等待

Chrome 独立临时标签直接挂载新版 `ContextViewer`，只读第 14 轮同一 `8765` 会话，不替换现役 Web 或增开服务端口。点击「查看较早运行记录」后渲染 34 条思考、49 条工具调用、47 条工具回执；实战轨迹继续推进期间，历史页 130 条仍留在原页。点击「返回实时」后恢复最新窗口，关闭临时标签。此为组件接真实 API 的浏览器验证，不是新版整站部署。

逐 Agent 核对轨迹和分页 transcript：GameReview 的 Bash `296→318` 在配置上限 600 秒内正常完成，实耗 280.333 秒；`417` 是输入 timeout=900 超过 600 的正常拒绝，随后的 Bash 成功。GameBuild 在 `410` 正常结束首个派发，旧收件游标提交至 9，五条 GameBuild 私信派发已合并。

继续只读跟踪直到定时等待到期：GameBuild 等待期间另外处理两轮点对点派发；GameReview 在 `441` 正常完成 Goal 报告，随后单独处理一轮私信。GameBuild 的同轮 Goal 续跑只生成派发 `14`，带原等待回执，轨迹 `481` 在截止后 15 ms 启动。至 `494` 队列和后台等待均归零，但续跑仍活跃，未重启或封存。

## 2026-12-17 · 第 14 轮实战复现 Agent 历史不可达

两位成员的实时 transcript 均有 `older_cursor`，但原工作台没有历史入口。直接读取回收了 GameBuild 20 条、GameReview 58 条较早的思考与工具条目；工作台现用同一会话和 Agent 的游标按页访问，浏览历史不覆盖仍在更新的实时窗口。Web 回归 8 项、定向 ESLint、生产构建和 release 38 项校验通过；新 Web 尚未部署，未声称浏览器实点通过。

旧实例继续在 `8765` 监控，轨迹推进至 327，无新增运行失败或待核对派发。实测 GameBuild 的 5 个 SSE 差量帧全部与并行全量流重建结果逐字节相同（其中一帧 215／335515 字节）；GameReview 在本次短观测窗口只有首帧，不据此判断丢帧。第 14 轮未停止或封存，下一轮拟用新 Web 和 Responses，并记录版本差异，不把两轮视为仅协议不同的性能对照。

## 2026-12-17 · 第 14 轮发现 Bash 沙箱说明缺口

实战轨迹增至 296，两位成员仍并行，未出现运行失败、待核对派发或后台积压。回查 GameReview 的 Bash 回执，确认本地测试服务的监听及到宿主 `127.0.0.1:8765` 的连接均被沙箱按设计拒绝；`xcrun_db` 警告可独立复现且不影响 Python 输出，不把它当作非零退出的根因。原工具说明只提到沙箱，未提示本机 HTTP 也受限。现在向模型明确说明宿主回环和 macOS 监听边界，并指向离线测试；权限不变。说明断言先复现失败，再与 Bash 和监控回归共 21 项通过。第 14 轮继续监控，改动留待新轮载入。

## 2026-12-17 · 准备按供应商对照完整实战

第 14 轮继续使用启动时的 Chat Completions；两位成员仍并行，轨迹从 94 增至 137。GameBuild 新增的 Bash 失败回执含退出码 1，未发现新的运行失败或待核对派发。启动器原本只能从公共配置读取协议，现支持按供应商键覆盖单轮配置副本；同供应商下的模型继承，其他供应商和公共配置不变。启动记录及新快照的部署信息带上不含端点、凭据的启动协议。已用夹具验证模型键与错误协议都会在创建轮次前拒绝、无显式协议仍用 Responses、旧快照保持可读；协议、流式与验收回归 48 项通过。未重启第 14 轮，也未提前创建第 15 轮。

## 2026-12-17 · 第 14 轮巡检与真实 Responses 复核

第 14 轮仍使用冻结的 Chat Completions 配置。监控在游标 37 配对到 GameReview 的 Bash `33→36`，70.467 秒后正常完成，未误报超时；GameBuild 的步骤 `26` 则单独记录为 `exec_failed`，未升格为运行失败。新版工作区缓存仍留在专用目录。

不改运行实例和持久配置，用现役版本的传输适配器在进程内按供应商切到 Responses，直接探测同一百智 `deepseek-flash`。无工具探测 HTTP 200、收到 4 次有效增量并匹配返回标记；只读模拟工具往返两次 HTTP 200，函数调用与结果的 `call_id` 一致，模型返回正确回填标记。没有启用 Shell/外部工具，无回退或重试。以上证明当前真实供应商的 Responses 传输与单次工具回填，不代替 Responses 下完整实战轮。对应监控、双协议流式及 Responses 传输回归 20 项通过。

## 2026-12-17 · Bash 缓存污染封存，修复后启动第 14 轮

第 13 轮监控将 GameReview 的 Bash 步骤 `77→78` 配对为 60.084 秒，实际退出码为 1，Agent 回执与轨迹均为 `exec_failed`，不是 Harness 超时。另查到第 13 轮封存的 996 个文件里，961 个来自根目录下的 `.npm`、`Library` 和 `node-compile-cache`。受限 Bash 原将 `HOME`、`TMPDIR` 指到工作区根，默认工具缓存混入了交付物对比。现改用工作区内的 `.teamharness/bash-runtime/`，从清单跳过该真目录、不删除其内容。65 MiB 缓存回归先复现超额拒绝，修后可封存；同名普通子目录仍正常入清单。真实 macOS 沙箱验证了缓存和临时文件落位、相对路径写入仍在工作区根，以及拒绝符号链接。

宿主 Rust 54 项、监控/Bash 28 项、双协议及工作区集成 3 项通过；release 38 项校验通过。第 13 轮有序停止，封存游标 184，最后补采到两位成员的 `user_cancelled`。第 14 轮在同一 `8765` 使用新库和空工作区，复用同一 Web 指纹并重提原题；两位成员再次相隔 2 ms 开始。真实运行已观察到 `.npm`、`Library` 和 `node-compile-cache` 都在新专用目录下，没有落到交付根。第 14 轮监控继续，尚未封存。

## 2026-12-17 · 第 13 轮开始实战与双 Agent 流复核

确认 `8765` 由第 13 轮唯一实例监听，旧第 12 轮快照保留。第 13 轮在空工作区创建并绑定新保存会话，再提交原题与 Goal。GameBuild 和 GameReview 的 `run_started` 为轨迹 `1/2`，相隔 2 ms；周期监控确认两者同时运行。

对两位成员各并行观察一条全量流和一条差量流。各 3 个非首帧重建后与全量流逐字节一致；匹配帧从 127982 / 115656 字节分别降至 832 / 2329 字节，重连均由全量首帧开始。另在各自同一连接确认同一派发、同一位置的文本块至少两次以前缀增长，并收到实际工具回执。监控在游标 60 补采到轨迹 26，保存 Bash `exec_failed`；Agent 记录报告同一错误码，未把工具失败升级为运行失败。此次实战使用供应商显式配置的 Chat Completions，不视为真实 Responses 验证；两种协议的 Pi 流式及工具回填回环回归共 7 项通过。

## 2026-12-17 · 第 12 轮复核与封存拒绝未知后台状态

第 12 轮继续由原启动器监控。两条跨采样的 Bash 步骤 `320→327`、`326→331` 正常结束（150 秒、159 秒），未误判为卡死。GameBuild 随后进入 Goal 后台等待，GameReview 仍运行。

只读比对派发库和实时轨迹确认两次定时续跑均在 `G-0001` 第 1 轮且各只产生一次派发：`1→9`（轨迹 `292`，到期后 7 ms 启动）、`9→13`（轨迹 `373`，到期后 6 ms 启动）。续跑没有抢占仍在运行的 GameReview，其五条点对点派发仍在队列中。

GameReview 在轨迹 `398` 正常结束第 1 轮，Goal 将其标为 `reported`。其收件游标提交至 `14` 后，五条已读私信的后备派发均标为 `finished` 且未被领取，没有触发额外模型轮。同一时点 GameBuild 游标为 `13`，收件序号 `15` 的私信派发仍待领取，未被连带合并。

GameBuild 的 Bash 步骤 `400→401` 耗时 113 秒，正常结束。待 GameBuild 在 `410` 完成第 1 轮，两位成员在 `411/412` 相隔 4 ms 启动第 2 轮，未读私信随后也已消费，排队清零。新增双协议回环回归：实际触发异步 Bash 超时，验证发起方先结束、下一派发只收到一条角色为 tool 的 `tool_timeout` 回执，原工具步骤配对失败终态。两项协议回归及 12 项工具／派发诊断回归通过。

旧轮采样显示未上报的后台活动计数为 `null`，但旧 CLI 仍可发布快照。新增回归分别省略两项计数，修复后无其他活跃证据时显示 `unknown`，封存要求两项显式为零。监控及封存 16 项通过；未停止或修改第 12 轮现场。

## 2026-12-17 · 退役链路清理

移除旧 Node 服务和重复业务线的剩余入口、未接入的 Rust 原型、退役夹具及未使用的前端组件。工具台账回归按权限策略校验工具名和必需标记，不再断言固定数量。Rust/Pi 回归默认构建当前锁定版本，不再隐式取历史临时二进制。CLI 默认读当前 `state`，现行文档删除已返回 410 的资源接口和旧本地库示例。全量 Node 串行回归 163 项通过，十个 Rust crate 的测试通过。打包、前端检查和类型生成校验通过；未重启实战实例或修改存档。

复核剩余入口时，保留 Rust 跨目录编入的模块和 Pi 工作器依赖，删除从未接线的提示词 `projectLayer` 预留分支，保留现行 profile 覆盖拒绝与工作区文件限制。当前 Node 全量串行 166 项、提示词与供应商定向复跑 10 项、Rust 110 项及三个独立契约脚本通过。Web 静态构建、类型生成、release 包 38 项检查及冻结工作器回放 21 项通过。第 16 轮仍在 `8765` 监控，查询时两位成员都在运行；未切换实战制品。

收尾复核移除 Rust 初始化代码中指向已删除手册的引用。当前工作树 Node 168 项、Rust 111 项、独立权限与审查脚本、Web 构建、release 制品校验 38 项及冻结工作器回放 22 项通过；未重启 `8765`，未修改实战库或隔离档案。

再核对现行入口，删去工作台对退役权限形状的兼容分支与 Agent 库旧形状重试；Rust 继续投影旧库记录。会话上下文和 Pi 工作器复用同一份团队约定，默认文本逐字校验不变。复验 Node 169 项、Rust 112 项、三个独立契约脚本、Web 构建、release 校验 38 项及冻结制品回放 13 项。第 19 轮仍在 `8765`，未重启或清空实战数据。

## 2026-12-16 · 封存检查覆盖同步后台等待

同步 `background_wait` 让出派发槽后，其等待落在 `team_dispatch`，并不增加 `pending_async_tools`。复现两项计数缺一时快照仍把会话判作空闲；状态接口新增 `pending_background_waits`，纳入独立等待和运行中 Goal 的等待，排除旧代次、已投递与已暂停 Goal。第 5 轮轨迹从 370 增至 434，两位成员仍有进展，GameReview 的定时续跑仍排在当前派发后，因此未停止或重启。

## 2026-12-16 · 封存检查纳入异步工具

第 5 轮后台续跑已入队，仍等 GameReview 的当前点对点派发释放执行槽；实时轨迹继续增长，超时样本来自沙箱内的 npm 查询，未发现模型派发超时。核对封存条件时复现另一个问题：没有被领取的前台派发时，旧逻辑会把仍有未结算异步工具的会话判作空闲。Rust 状态接口现仅暴露数量，验收器记录 `background` 并拒绝此时快照；老服务的未知计数标为 `null`，不改动旧轮数据。

## 2026-12-16 · Pi 本地工具纳入验收轨迹

第 5 轮 GameReview 的 `view` 参数拒绝出现在 Agent 记录，却不在 `/trace`；原路径只为转交 Rust 的调用建立工具步骤。新增执行完成后的 Pi 本地诊断帧，Rust 只持久化当前认领运行的脱敏步骤对；宿主接管的调用不重复记录，原运行的失败判定不变。双协议回归验证本地 `invalid_tool_arguments`、正确的步骤配对、无参数泄漏及宿主工具只记录一次。

## 2026-12-16 · 第 5 轮后台等待与监控隔离

GameReview 第一轮主动让出执行槽；定时到期后 Goal 续跑只入队一次，并留在已领取的点对点派发之后，没有抢占。另用同一实战会话对采样器注入主状态 `http_503`，确认改版仍读取两位成员摘要和同一轨迹游标、将主状态标为未知。手动状态检查和快照仍严格拒绝。验收工具 10 项通过；未中断运行中的第 5 轮，常驻采样器在下次启动时加载改版。

## 2026-12-16 · Goal 实战第 4→5 轮

第 4 轮轨迹确认 GameBuild 和 GameReview 的运行开始相隔 2 ms；升级前 `/stop` 确认取消两位成员，却在 Goal 中留下了旧的 `running` 标签。修复统一 Goal 状态迁移，硬停止和目标级终止清除旧派发状态、保留成员报告。新增回归先复现失败，修后通过；宿主 50 项、监控及真实 Pi 回环回归 16 项通过。

第 4 轮完整现场与 161 个文件的快照原地保留。第 5 轮在唯一端口 `8765` 从空库、空工作区启动；绑定后用原题重新派发 `G-0001`，接口及轨迹均确认两位成员实际并行启动，相隔 2 ms。实战仍由启动器采样，尚未判定本轮结果。

## 2026-12-16 · 隔离实战，第 5–7 轮

第 5 轮确认 Agent 缺少原生目录枚举，尝试 `/bin/ls -la` 被正常拒绝；模型端随后返回 `http_402`，监控记录 Goal 阻塞并停止，旧库与工作区已封存。新增 `list_directory`，保留命令白名单和成员授权边界。第 6 轮从空库、空工作区启动，两位真实 Agent 在只读档均成功调用，采样记录了结果。第 7 轮再换新库和空工作区，用原题启动 `T-0001` / `G-0001`，思考配置为 `high`，监控每两分钟查看主聊天、任务、Goal、成员记录与工具诊断。不以题目交付作为 Harness 通过条件，未改动正式 `8765`。

## 2026-12-16 · 隔离实战，第 1 轮监控

现役以 `isolated-rehearsal` 批次分开运行 Case 1.2 与 2.1；每轮新会话、空工作区，比较快照不覆盖。前一轮失败库已快照并归档。新版实际游戏会话写入 `review/probe.txt` 和 `reviews/ORACLE.md`，原缺父目录问题未复现。GameBuild 一次 `provider_timeout`，随后仍有派发运行；不得把请求超时或一次目录写入成功视为整题结果。磁盘多条不同命令触发工具超时，仍在执行。保留非零退出命令部分输出补丁已通过宿主与工具回归，尚未部署，等本轮静止或明确无法继续后封存再重启。

## 2026-12-15 · 多模型切换与浏览器实战

正式服务从新空库启动；现役旧主库与逐会话库移除，凭据保留。多模型配置、项目内 Pi 依赖与启停入口收敛已发布。浏览器确认当前模型 1,048,576/262,144；从工作台发起 TCASE-01/1.2，两个真实 Agent 成功协作但扫描员首次触发轮次上限；已要求只基于现有证据收尾。默认会话补只读初始化，由 2b0c4d2 发布。

## 2026-12-15 · Skills 与 Goal

技能目录 → Agent 授权 → 成员收窄 → 按需加载。Goal 复用聊天、任务和派发队列，逐行建目标，按 @ 顺序轮转，控制和状态并入任务卡。Rust 71、Node 5 项离线回归通过。下一步经批准重建前后端并重启，做浏览器和真实成员验收。

## 2026-12-15 · 按远端口径迁库到 var/，并加「Pi 模块根」配置项

主人要求「以远端版本为准」。原生 `scripts/rust-service.mjs` 把数据路径写死为 `var/data/harness.sqlite` 与 `configs/teamharness.json`（两者都在 `.gitignore` 里），于是按远端约定落位，不再另立一套：

- 停服 → 备份到 `tmp/prod-backup-2026-12-15T15-20-27/`（已在上一轮做过）→ 主库与两个会话库从 `backend/data/` 迁到 `var/data/`，旧目录整体挪到 `tmp/legacy-backend-data-20261215/`（只剩陈旧 0 字节锁）。
- 建 `configs/teamharness.json`（本地被忽略的文件），内容沿用 r6 配置。
- 起停改走 `node scripts/rust-service.mjs start|stop|status`（release + `--enable-full-access`，PID/日志在 `var/run/`）。
- `var/pi` 之前不存在：本机 Pi 装成两处（`pi-coding-agent` 在 `~/.npm-global/lib/node_modules/@earendil-works`，`pi-agent-core`/`pi-ai` 在它的嵌套 `node_modules`），任何单一目录都不满足 `pi.mjs` 的解析。建 `var/pi/node_modules/@earendil-works` 软链根（指向两处真实安装），作为仓库默认根。

随后按主人要求把 Pi 模块根做成 Harness 管理里的一项：

- `GET /api/v2/harness` 增 `pi_root`：`value`（配置值优先，否则探测值）、`source`（`config`/`detected`/`unset`）、`detected`、`valid`、`missing`、`candidates`（每个候选目录的缺口）。
- 探测顺序：环境变量 → 仓库 `var/pi` → npm 全局（`~/.npm-global`、`/usr/local/lib`）→ Windows `%APPDATA%\npm`；每个来源既查平铺布局，也查 `pi-coding-agent` 自带 `node_modules` 的嵌套布局。三模块（`pi-coding-agent`、`pi-agent-core`、`pi-ai`）齐全且版本为 1.7.0 才算可用。
- `PATCH /api/v2/harness` 接受 `pi_root`（字符串路径，必须存在且模块齐全，否则 400 并列出缺口；`null` 或空串清空回到自动探测），写入配置顶层 `pi_root`，仍受 `expected_revision` 乐观并发保护。
- 宿主 `credentials::apply` 在每次派发 Pi worker / run-preflight / context-worker 时按配置注入 `PI_MODULES_ROOT`，改配置不必重启服务；`rust-service.mjs` 启动时按「配置值 → 环境变量 → `var/pi` 默认」取根。
- 前端 `/settings/` 增「04 · Pi 模块根」：输入框自动填生效值（占位符给探测值）、显示来源与缺口、保存与清空两个按钮，头部锚点同步加了入口。

验收：`GET /api/v2/harness` 返回 `source=detected`、`valid=true`、探测到 `var/pi/node_modules/@earendil-works`，并列出自带的两个不完整 npm 候选（缺 `pi-agent-core`/`pi-ai` 或 `pi-coding-agent`）；坏路径 PATCH 返回 400「Pi 模块根必须是已有目录」；有效路径保存后 `source=config` 且配置落盘，`null` 清空后回到 `detected`；浏览器点「保存 Pi 模块根」显示「Pi 模块根已保存」，点「清空」显示「已清空，回退到自动探测」；`cargo test` 新增用例验证配置值真的注入 worker 环境。对话冒烟两位成员均有回复。

观察（未定性、未修）：本次冒烟中 Fuhua 与 Qianyin 都报 `exec` 调用失败（`arguments: 工具请求失败`），两者 `granted_tools` 含 `exec`、档位 `workspace-write`。与本次改动无直接关系（未动工具授权路径），但需单独排查。

## 2026-12-15 · 同步上游 fcaff23 到本机并补两处缺陷

主人要求从 GitHub 同步最新版。走 Clash 代理 `127.0.0.1:7890` 拉取 `origin/main` `f5a8330 → fcaff23`（"迁移到 Rust serving 并清理 Node 重复业务线"）。本地原有两提交（Ledger `store` 壳、`/api/v2/harness` 路由、`state.permission`/`concurrency`）已被上游 `harness.rs`、`web_reads.rs`、`context.mjs` 覆盖，`git reset --hard origin/main` 对齐，备份分支 `backup-pre-sync-20261215` 留存旧提交。

同步后修两处：

1. **macOS 构建失败**：`team-runtime-host/src/workspace_read.rs` 用 `File::as_fd()` 但只导入 `BorrowedFd`，缺 `AsFd` trait，`error[E0599]`。上游 `#[cfg(unix)]` 分支在 Windows 上不编译，所以对方构建没暴露。补 `use std::os::fd::{AsFd, BorrowedFd};` 后可编译。
2. **权限无法修复为缺省档**：`permission::restrict` 用 `mode(db)` 判"没变化"，而 `mode()` 在未记录时回落到 `workspace-write`，于是把"未设置"会话修复成 `workspace-write` 被判为无变化、不落库，页面永远停在"会话配置无效"（前端按 `permission.valid !== true` 整页阻断，修复按钮形同虚设）。改为按库里**显式记录**判断：未记录或有效执行档未变时只补写 `conversation-permission`，不推进 `control:run-generation`、不打断在途；真正换档仍走原事务。

切流：停旧 PID 34492 → `sqlite3 .backup` 备份主库与两个会话库到 `tmp/prod-backup-2026-12-15T15-20-27/`（integrity ok）→ checkpoint 并清 `-wal/-shm`、把两个陈旧 `.building-*` 侧文件挪到 `tmp/stale-sidecars-20261215/`（后删）→ 三个二进制换入 `tmp/r6-release/bin/`（旧版留 `.prev-20261215`）→ 起新 PID 72891。数据路径仍为 `backend/data/harness.sqlite`（上游 `scripts/rust-service.mjs` 默认的 `var/data` 在本机不存在，未改动）。

验收：`/`、`/settings/`、`/api/v2/harness`、`/api/v2/conversations` 均 200；三个会话加载齐（default/check/test2）；`default`、`test2` 原本无显式档位（新版按 Node 现役语义返回 `valid:false`），用 `PATCH .../permission {"mode":"workspace-write"}` 修复后 `valid:true`、代次不变；Chrome 实测页面不再阻断、历史与输入框正常，发消息收到 Qianyin 回复、`running/queued/needs_check=0`。`check` 会话原本就是 `read-only`，未动。

未做：push（主人此前要求先不推）；上游新增的 `scripts/rust-service.mjs` 起停口径未替换本机现役启动方式；`configs/teamharness.json` 仍不存在，沿用 `tmp/r6-release/teamharness.r6.json`。

## 2026-12-15 · 正式 8765 切换 release 构建

`team-runtime-host`、`r5-sealed-api`、`sqlite-manual-dispatch` 完成 `cargo build --release --offline --locked`；隔离 release 服务实测 state 正常、真实模型回复 `release ok`、context 200、`/new_task` 返回 `T-0001`。停正式 debug 服务（PID 14876），备份 `tmp/prod-backup-2026-12-15T06-41-35-867Z/`、checkpoint 全部库并清侧文件；`scripts/rust-service.mjs` 默认目标改为 `release` 并启动正式服务。当前正式 PID 19664、宿主 PID 7148，进程路径均为 `target/release`；`/`、`/settings/`、`/api/v2/harness`、会话列表、默认会话 `/state` 均 200（permission=full-access/valid=true/concurrency=3/agents=3）。未提交/推送。

## 2026-12-15 · 第二批 Node 无引用文件删除（主人确认后执行）

主人确认第二批后删除 13 个旧原型/验证文件（chat-admission-lane、root-markdown-transport、session-admission-entry、root-markdown-host、root-markdown-helper/tests/protocol、team-runtime-host 的 member-tool-projection/provider-failure/verify、team-runtime-candidate/verify、team-runtime-recovery/verify、workspace-role-serve/broker/policy）与 `scripts/interactive-demo.mjs`；`src/interfaces/cli/main.mjs` 移除已失效的 `accept`。`tests/` 按主人选择保留为资料但已陈旧。复测：CLI help/config/Rust HTTP api 正常，`accept`/`serve` 返回未知命令；隔离真实模型回复 `batch2 ok`（messages=2、needs=0）；正式 8765 PID 14876 保持运行；未提交/推送。

## 2026-12-15 · 第一批 Node 重复业务删除（主人确认后执行）

主人确认第一批后删除：`src/interfaces/http/server.mjs`、`src/application/conversations.mjs`、`src/infrastructure/atomic-file.mjs`；`src/interfaces/cli/main.mjs` 移除 `serve`、`agent` 与 Node 本地 `api` 运行时，保留 `config`、`accept`、`maintenance`、`workspace-role-preview` 及仅走 Rust HTTP 的 `api`。验证：CLI help/config 正常，`serve` 返回未知命令，`HARNESS_RUNTIME_MODE=rust-http` 的 api GET 成功；隔离服务删除后真实模型回复 `post-delete ok`，context 返回 200；正式 8765 PID 14876 保持运行。`tests/` 与 `scripts/interactive-demo.mjs` 中引用了已删除模块的脚本暂时保留但已陈旧，待主人确认下一批；未提交/推送。

## 2026-12-15 · Chrome 交互复测：供应商保存与会话重命名

隔离 8767 浏览器操作：设置页点击“保存供应商”显示 `供应商已保存（1 个）`；会话管理中把 `UI rename smoke` 改为 `UI rename done`，接口列表确认新标题生效。正式 8765 PID 14876 不受影响；隔离服务、浏览器与临时数据已清理。

## 2026-12-15 · Chrome 交互复测：宏观提示词保存与新建/删除会话

隔离 8767 浏览器操作：设置页“保存宏观提示词”成功并显示 `系统规范已保存 · v6`；首页“新建会话”弹窗显示名称、工作区、权限、Agent 列表，创建 `UI create smoke`（仅 A）后接口列表为 2；会话管理点击“删除”→“确认删除”后，该会话从列表消失。正式 8765 PID 14876 未受影响；隔离服务、浏览器与临时数据已清理。

## 2026-12-15 · 重启恢复验证

隔离 8767 创建只读会话“Restart smoke”，改名为“Restart smoke persisted”，真实模型回复 `restart ok`（messages=2）；停服后 checkpoint 全部库、清理侧文件，以同一数据重启；会话列表保留新标题、消息正文与游标保持，`running/queued/needs_check=0`。正式 8765 PID 14876 未受影响；临时服务与副本已清理。

## 2026-12-15 · Chrome 交互复测：权限切档与成员屏蔽/恢复

隔离 8767 浏览器操作：会话设置弹窗点击“切换到只读”，API 返回 `mode=read-only/valid=true`；点击“切换到完全访问”后恢复 `full-access`；Agent 卡片点击“暂时屏蔽”，状态接口显示 A blocked；点击“恢复接收”后 blocked 为空。正式 8765 PID 14876 保持不变，隔离服务与浏览器已清理。

## 2026-12-15 · Chrome 浏览器交互复测（设置/权限/成员/上下文）

在隔离 8767（从正式备份复制）用 Chrome 实测：设置页点击“保存为新版本”成功创建 A v2；会话设置弹窗显示完整权限档位与并发上限 3；成员配置弹窗保存思考强度“中”后 API 显示 `reasoning_effort=medium/revision=1`；上下文查看器打开并显示 A 视角聊天记录。正式 8765 保持运行（PID 14876）。未在正式库发消息或改配置；浏览器与临时服务已关闭清理。

## 2026-12-15 · 接口复测修复：会话改名/归档回执、Agent 库 tools 草稿

隔离复测发现并修复三处 Rust 迁移缺陷：
1. 会话改名/归档的宿主回执缺少校验，导致 r5 判 `invalid host reply` 并禁用写者；补齐 `rename_conversation`/`archive_conversation` 回执校验。复测改名 200、切档 workspace-write 200、归档 200 且从目录消失、删除 200 且从目录消失。
2. Agent 库草稿 `{id, profile, prompt, tools}`（设置页“保存为新版本”实际请求）被旧 schema 拒绝；`parse_legacy` 支持可选 `tools`（校验为 read/write/edit/exec 的无重复列表），`legacy_record` 持久化 tools；复测创建 A v2 返回 `tools=read,write`，canonical 读取一致。
3. `/new_task` preflight 因 `\\?\` verbatim 路径失败已修复（见前条）。

为更新二进制短暂停正式服务，重新备份 `tmp/prod-backup-2026-12-15T05-38-52-159Z/`、checkpoint 清侧文件后以新二进制重启；当前正式 8765 PID 14876。测试：agent-library-schema 0/0、r5 17/17、host 25/25。

## 2026-12-15 · 收敛 Node worker 边界与删除候选清单

`run-preflight.mjs` 去掉 `tests/accept.mjs` 依赖（夹具配置内联），并对 Node 收到的 `\\?\` verbatim 路径做归一；修复隔离环境 `/new_task` 报 `approved command preflight unavailable`（手工/宿主预检路径不一致），复测 `/new_task ... @A @B` 返回 `T-0001`、`run_status=ready`。静态 import 闭包：worker 从 67 个文件降至 43 个，且不再包含 Node HTTP server / tests；新增 `docs/node-deletion-candidates.md`，列出必须保留的 43 个 worker 文件、34 个 server-only 文件分类及第一批建议删除项，等待主人确认后才删除。正式 8765 Rust 服务继续运行（PID 19752）。

## 2026-12-15 · 正式 8765 切回 Rust serving

确认 8765 无监听、无 Node/Rust 占用后，备份正式库到 `tmp/prod-backup-2026-12-15T05-25-16-561Z/`；主库 + 7 个会话库 integrity_check 均 ok，逐库 checkpoint（busy=0/log=0）并清理侧文件。新增 `scripts/rust-service.mjs`（start/stop/status，加载本机模型密钥但不明文输出，detached 启动）并启动正式 Rust 服务：PID 19752，`--enable-full-access`，日志 `var/run/teamharness-rust.{out,err}.log`。实测 `/`、`/settings/`、`/api/v2/conversations`、`/api/v2/harness`、默认会话 `/state` 均 200（permission=full-access、valid=true、concurrency=3）；Chrome 只读核对正式首页与设置页正常。Node 重复业务线尚未删除，待列最终保留/删除清单确认。README 顶部与切流证据已更新。

## 2026-12-15 · 修复 C 的 tool_error（可恢复工具错误语义）与并发队列复测

浏览器验收中 C 的 `tool_error` 定位：C 调用了参数不合法的 `stop_working`，host 返回 `invalid_tool_arguments`；worker `chat-tools.mjs` 未把 `stop_working` 等 host 路由工具的错误按 Node guarded 的 recoverable 集合分类，导致可恢复前置错误被终止整轮。修复：host 路由集合纳入 stop_working/handoff/点对点工具，recoverable 判断改用 Node 的完整 guarded 码集合。真实模型复测：read-only、concurrency=1、A/B/C 三人，发送回复指令后 A/B/C 均回复 `queue ok`，`needs_check=0`，全部 idle。测试 r5 17/17、host 25/25。

## 2026-12-15 · 补齐 state.context_usage

状态接口通过受控 `context-worker` 计算 `state.context_usage`（成员 tokens/window/percent），spawn 超时 60s、回执校验已补；隔离实测默认会话状态请求约 369ms，返回 A tokens=7697/window=12000/64.1%、B=12104/12000/100%、C=7376/12000/61.5%。测试 r5 17/17、host 25/25。

## 2026-12-15 · 状态接口补齐压缩/并发投影

`state.agents[].compaction` 投影补齐（Agent 库 profile 的 compaction.enabled + 会话 context-log 检查点计数/时间），`state.concurrency` 与 `state.permission.concurrency` 同步；隔离实测 `concurrency=3`、A 的 `compaction={enabled:true, checkpoints:3, last_at:...}`。仍未迁移 `state.context_usage`（前端可选降级），已记录在边界文档。

## 2026-12-15 · 真实浏览器基础验收（Chrome + Rust 隔离服务）

通过 browser-use 驱动本机 Chrome 打开隔离 Rust 服务（8767）：首页会话、成员、任务面板与设置页（供应商、Agents 仓库、默认工具全选、思考强度中文档位、宏观提示词）正常渲染；在首页输入消息并点击发送，收到 Agent B 回复 `browser ok`。验收后关闭本次启动的 Chrome 与标签、停止桥接与 Rust 临时服务，并清理副本/临时脚本。同一次发送后页面显示 C 运行失败 `tool_error`（B 正常回复）；该运行行为未在本轮定位，留作后续排查。未做其余 UI 全量交互、多成员并发压测或正式 8765 切流。

## 2026-12-15 · 凭据文件热注入与配置校验凭据回退

新增宿主 `credentials.rs`：每次启动 Pi worker、`run-preflight`、`context-worker` 时从部署配置旁的 `teamharness.credentials.json` 注入环境变量；Rust `config_validate` 在进程环境缺失时回退读取该凭据文件判定 ready。隔离实测：父进程不设置 `DEEPSEEK_API_KEY`、仅副本凭据文件提供密钥时，Rust serving 启动成功；真实聊天回复 `credential ok`，默认会话 A 真实压缩仍 `compacted`（tokensBefore=7697）。`chat` 的 `request_id` 语义与 Node 现役一致（仅 `/new_task`），已从差异清单移除。测试：r5 17/17、host 25/25。

## 2026-12-15 · 迁移上下文预览与手动压缩接口（受控 Pi 边界）

Rust 新增 `GET /api/v2/conversations/:id/agents/:agent/context` 与 `POST .../compact`，经宿主 `preview_context`/`compact_agent` 控制面调用受控 Node `context-worker.mjs`（Pi 投影/摘要边界）。隔离实测：默认会话 A context 返回 200（messages=8、tools=14）；新空会话 compact 返回 `not_needed`；默认会话 A 真实压缩返回 `compacted`（tokensBefore=7697）并写入 `context_compacted` 流事件。补齐宿主控制等待：compact 900s、context 60s；r5 回执校验补齐。上下文历史/检查点底层仍按兼容边界保留 Node/Pi worker，不重复重写 Rust。测试：r5 16/16、host 24/24。

## 2026-12-15 · 配置校验去 Node 子进程

`r5-sealed-api` 新增 `config_validate.rs`，替换 `operations.rs` 中通过 Node `loadProfiles/runStatus` 校验 Pi 配置的子进程：纯 Rust 校验 profile 字段、HTTPS/凭据引用、数值/压缩/思考/权限字段、Agent 预设、工作区规范路径与 active ready 状态；`Approval::with_pi` 改用 Rust 校验结果。隔离启动实测成功，`run_status=ready`，`/api/v2/conversations` 与 `/state` 可读。r5 单测 16/16 通过。Node 仍由 Pi worker 的 `provider-settings.mjs` 等业务依赖需要。

## 2026-12-15 · 迁移成员屏蔽/恢复（Node 新功能）

补齐 `PATCH /api/v2/conversations/:id/agents/:agent/reception`：写 `agent-reception:<agent>`、推进 chat/inbox 游标与 broadcast-seen、丢弃该成员 pending/claimed 派发、清等待、写 `agent_reception_changed` 流/检索事件、屏蔽时取消活动 worker（会话记录标记 interrupted/hardStop）；`state.agents[].blocked`、recovery 认领、chat/命令/点对点入队接入屏蔽过滤。隔离副本实测 block/unblock 均返回正确 `blocked` 值、状态与流事件可见；被屏蔽成员收到聊天后 `queued=0/running=0`。运行中成员被屏蔽的即时取消真实模型路径未实测。

## 2026-12-15 · 迁移成员并发上限（Node 新功能）

补齐 Rust `conversation-concurrency`：权限接口返回 `concurrency`/`concurrency_range`（缺省 3、1–8），`PATCH /permission {concurrency}` 写记录并可触发补位，状态接口同步；`team-runtime-recovery` 新增带并发容量的 `recover_with_limit`，宿主恢复/补位按活跃 claimed 数限制新认领。隔离副本实测 GET/PATCH/state 与 `concurrency=9` 拒绝 400 均通过；多成员真实模型队列压测未做。另补 `team-runtime-recovery/build.rs` 以解决 Windows 下该 crate 测试链接 `sqlite3.lib` 失败。

## 2026-12-15 · 迁移后删除标准确认

主人确认：Node 业务线在迁移验收完成后，**功能与 Rust 重复的 Node 部分一律删除**；**无法迁移且兼容运行必需的部分保留**。删除前按文件/模块列保留与删除清单，逐项标注“重复功能/兼容必需”并再次确认。已写入 `docs/rust-node-boundary.md`；新 goal 已开启，继续完成剩余功能迁移、解耦、验收与正式切流。

## 2026-12-15 · Rust 迁移边界清单与成员聊天记录接口

新增 `docs/rust-node-boundary.md`：列出 Pi/Node 运行时必须保留的边界、当前 worker 仍 import 的 Node 业务模块、前端构建工具链、r5 中仍调用 Node 的配置校验、已迁移与未迁移功能矩阵，以及删除 Node 业务线前需主人确认的范围。该文件未执行任何删除或切流。

补齐 `GET /api/v2/conversations/:id/agents/:agent/transcript`：共享流最近 200 条可见消息、最近一轮 assistant 过程与游标。隔离服务实测默认会话 A 返回 200（conversation=76、last_run=20）。仍是未完成迁移（context/compact、membership reception、并发上限、上下文压缩、worker Node 业务依赖、真实浏览器验收、正式切流与删除均未完成）。

## 2026-12-15 · Rust serving 真实模型端到端聊天打通（Windows，隔离副本）

在隔离副本上创建只读会话并通过 Rust serving 发送真实聊天（DeepSeek）：最终模型回复 `Rust smoke ok.`，`state.messages` 含用户与 A 回复，`A` 回到 idle，`dispatch_needs_check=0`，trace 为 `run_started,tool_started,tool_finished,tool_started,tool_finished,run_finished`。此前同一路径真实模型失败，定位到并修复：
- Windows 新建会话失败：`File::open` 只读句柄 `sync_all` 触发 os error 5；改为写句柄同步，目录同步用 `platform::sync_directory`（Windows 无目录 fsync，暂为 no-op，需后续独立复核持久性口径）。
- 宿主 `valid_workspace` 仅接受 `/` 开头，Windows 下拒绝新会话工作区；已改为平台绝对路径口径并补测试。
- Pi worker 读取来自 Rust canonicalize 的 `\\?\D:\...` 时 Node `realpathSync` 报 EISDIR；`context.mjs` 统一归一去 verbatim 前缀。
- Node `Ledger` 新增 `isAgentBlocked` 依赖 `this.store.get`，worker 只读 Ledger 模式补最小 `store` 桩（不改写库）。

**仍未完成**：真实浏览器 UI 验收、成员屏蔽/transcript/context/compact/并发上限、上下文压缩、worker 对 Node 业务模块依赖、配置加载 Node 子进程、切流（WAL 侧文件 checkpoint + `--enable-full-access` 闸门）与删除 Node 线。

## 2026-12-15 · Rust serving 隔离端到端冒烟与权限契约修复

在隔离副本（端口 8767，携带 `--enable-full-access`，临时工作区）首次跑通 Windows Rust serving：首页、`/settings/`、Harness、会话目录、状态、成员设置 GET 均 200；Harness PATCH 与成员设置 PATCH（tools/personal_prompt/reasoning_effort）实测成功。冒烟发现并修复：`state` 缺少 `permission`（前端因 `valid !== true` 阻塞）；权限响应缺少 `valid` 且把无档位默认成 workspace-write；`available_modes` 仍按工具清单判可用（改为不受工具清单影响，仅 full-access 受操作员闸门约束）；`chat`/`run` 未拒绝无效权限；`sqlite-manual-dispatch` 缺少 Windows SQLite vendor `build.rs` 导致无法链接。构建顺序补齐 worker 后可用。

**切流前实测门槛（未在正式库执行）**：根库与逐会话库必须在停机后 checkpoint 并清理 `-wal/-shm/-journal` 侧文件，否则 Rust `immutable` 打开会拒启；当前正式 `var/data/harness.sqlite` 仍带 4MB WAL，需按 runbook S3 在有权限的维护窗口处理。正式默认会话现存 `full-access` 档位，Rust 不带 `--enable-full-access` 时会判为 invalid 并拒绝聊天/运行。未做真实模型与浏览器回归，未切 8765。

## 2026-12-15 · Rust serving 迁移：Windows 可构建化与工具策略起步

Windows 上修复 `r5-sealed-api`、`team-runtime-host` 的 Unix 专属文件与信号依赖，新增 `platform.rs`/`windows_workspace.rs` 和 SQLite 3.55.0 Windows x64 vendor 库与 `build.rs`；`cargo check --tests` 通过，`r5-sealed-api` 10/10、`team-runtime-host` 24/24、`sqlite-manual-dispatch` 检查通过。Unix 原有 `openat`/根 fd 实现以 `cfg(unix)` 保留，Windows 走路径式检查（不是句柄固定等价实现，仍需独立复核）。

工具策略开始向 Node 最新契约迁移：`permission-policy` 新增必需工具、默认可选工具、Agent 默认满工具与会话覆盖过滤函数，`team-runtime-host` 的授予工具集改为不再按权限档位删减（权限在工具调用时拒绝）。`r5-sealed-api` 的成员工具投影改为纯 Rust（不再调用 Node `memberToolProjection`），默认全部可选工具、必需工具始终存在，只读档不再阻止成员编辑设置（权限无效才阻止）；成员写入校验同步改为可选工具子集（含 read/write/edit/exec），只拒绝 bash、必需工具和未知项。`pi-worker.mjs` 去掉对 `tests/accept.mjs` 的导入，夹具配置与 callReply 内联；`r5-sealed-api` 新建会话接受并保存显式 `permission_mode`（缺省只读，非法/未知权限拒绝），新会话库写入 `conversation-permission`；新增 `PATCH /api/v2/conversations/:id` 会话改名（经宿主 `rename_conversation` 事务写根目录记录，默认会话与已归档会话拒绝）；新增 `DELETE /api/v2/conversations/:id` 与 `POST .../archive` 归档（校验会话库无 pending/claimed/needs_check 派发、无等待且无运行/待核对会话后，由宿主写 `archived_at` 并从运行目录移除；启动加载和目录/单条投影过滤已归档会话，归档的 SQLite 文件保留）。新增 Rust `GET/PATCH /api/v2/harness`：读取配置版本、宏观提示词、供应商（不回传工具集）、工具目录；支持系统提示词与供应商配置保存，供应商 API Key 写独立凭据文件、变更端点强制重填 Key、删除 active/被 Agent 引用供应商拒绝、原子替换与失败恢复凭据，保存后更新进程环境（已运行宿主进程的旧环境刷新仍待处理）。成员设置扩展为支持 `personal_prompt`、`reasoning_effort` 与 `revision`（conflict 校验），成员投影/写入改为完整设置对象 CAS，并把这些覆盖带入受控 Pi worker 的模型作用域与 provider 设置（个人提示词进入模型前缀，思考强度按成员覆盖优先）。`permission-policy` 12/12、`r5-sealed-api` 14/14、`team-runtime-host` 24/24 通过；其余差异（成员屏蔽、transcript/context/compact、上下文压缩、worker Node 业务依赖剥离等）尚未完成。

## 2026-12-10 · 切流前置门一键自查（P0–P7，只读）

新增 `scripts/cutover-preflight.mjs`：一条命令做 §1 P0–P10 的只读自查，输出 `PASS/FAIL/WARN/SKIP` + 证据 + 处置提示 + `go`；`--json` 供归档。只读打开用 `mode=ro&immutable=1`，不 checkpoint、不删侧文件、不起停服务、不读凭据内容。

- **正式库直跑**（Node 95771 仍存活）：`NO-GO`，FAIL 5 / WARN 1 / PASS 15 / SKIP 1。其中 P1 catalog、P1 01e8 缺表、P2 c8dc 的 claimed/running、P3 侧文件都是 `immutable=1` 不合并 WAL 的暂态（证据已标「主文件口径」）；P5 是真实缺口：`entries` 只有 Node。
- **一致副本复跑**（SQLite backup API）：P1/P2/P3 全 PASS，仅 P5 FAIL；说明前四项不得按行处置。
- **沙盒复跑**（副本 + 双 entries + 空端口）：GO，21 项 PASS。
- 失败路径已验：P0 坏配置、P6 缺包、P4 未认领监听者、P2 合成 pending/claimed/running/pendingTools/wait。
- 未验：P7 `auth_tokens.json` 缺失/不可读分支（未移动真实凭据文件）；P5「只含一条 entry」的独立用例（当前双 Node entry 已覆盖“缺 Rust”）。

文档：`docs/rust-cutover-runbook.md` §13（用法、输出、映射、口径、失败动作、本次实跑）。证据：`tmp/cutover-preflight/{real-run,copy-run,sandbox-run}.{txt,json}`。

## 2026-12-10 · P8 切流准备：副本回退演练与 Runbook（未切流）

在正式库的一致副本（`tmp/p8-cutover/`）上完成，正式 `8765` 未起停、`59431` 未动、`projects.json` 与 `backend/data/**` 未改。

- **一致备份**：SQLite backup API（只读连接 `.backup`）逐库备份主库 + 4 个会话库；源库前后 inode/SHA/计数/历史摘要不变。实测 `cp` 热主文件的代价：`01e8…` 得到 0 表空库（`integrity_check` 仍报 ok），`c8dc…` 丢 2 条消息/2 条 stream。
- **Rust 写 → Node 原址复开**：`serve-operations`（假凭据 + 不可达回环，全部 `run:false`）写 `T-0003`/`E-0003` 与命令回执；Node 同路径复开，读全量历史/回执/队列空态，同 `request_id` 重放 `replayed:true`，并续写 `T-0004`；前 13 条消息摘要在 Node 写后不变。**结论：能复开。**
- **Node 写 → Rust 读**：Node 建任务/结项/事项后 Rust 只读接管，关键字段一致。
- **只读影子**：18 条 `same=false`。已登记 15 处（9 条退役 410、2 权限口径、2 config 端点、2 settings 字段）；**1 处未登记且阻断**：Rust `/state` 过滤 `direct/reply`（33 vs Node 50），而前端「点对点」面板就是读 `state.messages` 的这三类。
- **另一阻断**：正式配置 `active=proposed`（`network:false`），`--pi-node` 实测拒绝启动（`operator-approved Pi config ... active profile ready`）。
- **首启迁移**：Rust 首次启动在每个库建 `audit_event`/`workspace_prompt_version`（4 个对象），影子因此不是零写。
- **构建**：演练期间源码被并发改动，20:01 `permission.rs` E0618 编译失败、20:09 后恢复；演练用 `tmp/p8-cutover/build-final`（SHA 已记），切流构建必须重做。

产出：`docs/rust-cutover-runbook.md`（P0–P10 前置门、S0–S9 切流、R0–R7 回退、观察期、不覆盖清单）；证据索引 `tmp/p8-cutover/evidence/p8-evidence.md`。

## 2026-12-10 · 后端全链在 59431 打通，前端两处集成缺口用真实浏览器验出

`prepare` 重建后 `59431` 起在 PID 86729。实测后端全链：旧路由 `/api/tasks`、`/api/sessions`、`/api/config` 均 **410 retired**，未知路径仍 404；`GET …/config` 返回 `consistent:true` 与逐成员文件可用性；`PATCH …/config` 写 `workspace_prompt:{A:"SCOPE.md",B:"notes.md"}` 成功（58/65 字符文本入 `workspace_prompt_text`，重放 `changed:false`）；`…/agents/A/settings` 现返回 `writable:true`、`availability:"configured"`、`active_tools` 含 `write/edit/exec`；三档 `available` 全 true（11/14/14 个工具），`approval_policy:"not_implemented"`。

`scripts/interactive-demo.mjs` 的 seed 同步补齐：profile 默认含 `write/edit/exec`、顶层 `harness_system_prompt`、工作区多一份 `SCOPE.md`；否则每次 `prepare` 会把这两项冲掉（第一次重建就踩到了）。

真实浏览器（browser-use）双端口验收：**8765** 旧契约分支正常（「会话权限」显示"未选择（保留旧权限）"、只给"切换到只读"；「会话管理」逐项显示"后端未提供"，无报错）；**59431** 新契约分支正常（三档中文标签 + 可用性与工具数、审批未实现告警、`切换到只读/完全访问`、denied_tools 折叠）。**两处缺口**：右栏「会话管理」只读 member-role 的 `workspace_prompt_available`，没调用新的 `…/config`，所以即便配置已生效仍显示"后端未提供"（已派修）；`writable` 只在 Rust 侧返回，Node 侧仍缺（按冻结口径不补）。

## 2026-12-10 · 59431 验收台按最新源码重建，权限三档端到端验通过

按"已有能跑的实现要复用"的教训返工：`scripts/interactive-demo.mjs prepare 59431` 重建后经 `project-launcher` 起停（PID 25469 → 63501），`/` 200、`/api/v2/state` 正常。这是 P2/P3 第一次进真实 serving 路径验，不再只靠 crate 级测试。

实测（HTTP，会话 `3d4c53fb`）：`GET …/permission` 返回 `available_modes` 三档真枚举（`read-only` available、`workspace-write`/`full-access` 因 profile 未授 write/edit/exec 而 `available:false` 并带原因）、`approval_policy:"not_implemented"`、`exec:"whitelist"`、`denied_tools` 逐工具给码；`PATCH` 走 `workspace-write → full-access → danger-full-access（别名落规范名）→ read-only` 四次往返全部生效，非法档位 `legacy` 被显式拒绝。三份平行实现在 serving 路径上已收成一份。

未验：`harness_system_prompt` 在真实 provider 请求里是否为首条 system（需抓 wire）；旧路由仍未返回 410（`/api/tasks` 现为 404，P1 的 410 映射待落）。

老板定下语义 A（档位=副作用上限，profile=启用清单）后，给 demo profile 补授 `write`/`edit`/`exec` 并在配置顶层写入 `harness_system_prompt`，重启（PID 63501 → 67916）后复验：三档 `available` 全 true，read-only 11 个工具、workspace-write/full-access 各 14 个（多 `write`/`edit`/`exec`），`bash` 仍无条件拒绝。**发现一处语义空洞**：`workspace-write` 与 `full-access` 当前工具集完全相同，只差在"根内写"与"exec 白名单"尚未按档放开；P7 需把 full-access 落成"取消根内限制 + exec 放开"（Codex danger-full-access 语义），否则两档名不副实。

## 2026-12-10 · 旧入口书面退役、权限三档落地、历史壳清理

老板确认这套体系只经 web 前端操控、历史路径不care，于是旧 API 按 A 书面退役：`docs/rust-legacy-retirement.md` 逐条登记 33 处差异（未接路由 26 / 错误体 4 / 空体 3），旧路由统一改判 HTTP 410 `{error:"retired"}`，"200 + 空体"契约作废；将来若要命令行，是新 API 的薄壳，不复活旧路由。

P3 权限升级：新建 `src/prototypes/permission-policy` 作单一实现（`Mode` 三档 `read-only`/`workspace-write`/`full-access`，接受 `danger-full-access` 别名），原 `team-runtime-host` 与 `r5-sealed-api` 三处平行点改为只引用它。切档可逆并推进代次（旧 dispatch 被拒、旧 worker ESRCH），read-only 下写/exec 零副作用，六类越界路径全拒。实测 permission-policy 7 passed、team-runtime-host 14 passed、`tests/p3-permission-tiers.mjs` PASS；冻结的现役 Node 163 文件 sha256 未变。**approval policy 未实现**（无审批通道），exec 仍是白名单，已在 `docs/harness-permissions.md` 明写。

历史壳清理（老板授权"该删就删"）：删除空壳目录 `frontend/`、`protocol/`、`backend/{application,infrastructure,tests}`、`src/interfaces/legacy-web/`、`docs/historical/`，以及 45+ 个 Rust 构建产物目录；保留 `tmp/interactive-demo`（59431 验收台）、`tmp/p3`、`tmp/g146-target`（冻结证据）。`tmp` 22G → 7.7G。`tests/routing.mjs` 中只读 legacy-web 文件的那组 P7 断言随文件一并删除。

遗留：前端仍按旧契约解析 `available_modes`（只认 legacy/只读），切流前须同步；两个旧权限测试失效，交修复并改为自足断言。`59431` 候选为 16:42 构建，早于本批改动，需 `prepare` 重建后再验。

## 2026-12-10 · Rust 迁移重启：P0 冻结基线与非逐条复核口径

迁移停摆经老板确认后重启，口径三条：新功能只写进 Rust 候选（现役 Node 冻结，仅作旧契约参照）；前端只加按钮与弹窗、不改布局；验收按 R0–R6 阶段门统一判，存量目标只抽查、不逐条复核。

P0 交付：`docs/rust-baseline.md`（Node 76 文件 / 9915 行 sha256 锚点、全量 147/147 退出 0、旧契约 42 项 33 处不等价归并、不覆盖清单）；`docs/rust-cutover-gates.md`（R0–R6 逐阶段退出条件 / 必须证据 / 判定方法 / 签收人，11 项切流门）；`tmp/p0-gates/backlog-inventory.md`（173 条三档：A 127 阶段门覆盖、B 33 需并证、C 13 可归档，另 15 条抽查建议）。全程只读黑板，未改任何目标状态。

关键事实：43 个 Rust 场景脚本中 40 个直接把 Node 实现当 oracle，新功能落地后这些测试评不出正确性，功能侧必须自建 Rust 自足断言。调用方盘点：新前端对旧 API 零依赖，旧入口只剩 legacy-web 与 CLI 的 `agent` 子命令、`api` 默认 `/api/tasks`。下一步待老板裁定旧 API 退役或兼容；`harness_system_prompt` 独立层已并行开工。

## Rust 后端可交互演示（隔离端口）

新增 `scripts/interactive-demo.mjs`，用当前源码离线构建三个 Rust 二进制，在独立 SQLite 与会话库上以 `serve-operations` 启动完整 serving 路径（宿主持有工作区根 fd、真实 Pi worker、真实百智云 `deepseek-flash`），由 `project-launcher` 以工程名 `TeamHarnessInteractive` 单实例起停在 `127.0.0.1:59431`。正式 `8765` 与正式库未改。

浏览器实测（browser-use）：`@A 请一句话报到` 触发 A、B 各自真实回复并列出工具；`@A 用 read 读 notes.md` 由 A 读到根句柄文件并原文返回，B 独立 read 复核一致。离线全量 147/0，见 `tmp/accept-Fh3qUi/report.json`。使用与限制见 `docs/rust-interactive-demo.md`。

## 会话成员权限入口（离线）

`/permission` 复用会话成员设置；新增目录工具因严格路径边界未获验证而关闭，保留原预设授权。独立离线全量 143/143，前端生产构建通过，见 `docs/acceptance.md`。未做浏览器交互或真实模型验证，正式 `8765` 未重启。

## 聊天预装与定向打断

普通聊天仍广播全员：空闲成员立即处理，忙碌成员下一次模型请求带上新消息；若当前回合未读则后续派发。`@Agent` 只打断选中成员，`@all` 打断当前会话全员。命令路由不变。全量离线验收见 `docs/acceptance.md`；尚未重启正式服务加载运行逻辑。

## 会话广播、并发派发与 Pi 边界

独立复核返修覆盖队友诊断正文过滤、跨渠道预装顺序，以及成功 `stop_working` 的同轮正文处理。离线专项 6/6，全量 127/127，已交 Parfit 复验。

普通聊天先原子提交全 roster、代次、用户广播及派发意图。各成员由 SQLite 单独认领并并行开跑。显式 `broadcast_to_team` 按序落共享账本，不唤醒成员。`speech` 保留用户和运行视角。Pi 通过可注入适配器执行，沿用项目说明加载和取消设施。`stop_working` 可独立结束。

离线报告见 `docs/acceptance.md`。正式切换由主控授权的接手线程处理。

## 第二阶段硬停止

会话运行代次分入 `backend/application/` 和 `backend/infrastructure/`。专项 3/3、全量 115/115。正式 8765 已更新，`browser-use` 从聊天框提交 `/stop` 验证用户入口。第二阶段的队列持久化、命令幂等和崩溃恢复为后续交付。

## 第一阶段运行轨迹

新增会话级轨迹 API 和共享 Schema。SQLite 保存脱敏后的运行与工具步骤，旧历史一次性回填。轨迹支持 `recent=1` 与 `after` 游标。离线专项 3/3，全量回归 112/112。前端构建通过，本机 8765 已更新。用 `browser-use` 在「讲笑话」所在会话展开了 DeepSeek-B 历史失败记录，看到固定错误码以及运行、步骤 ID。接口和证据见 `backend/API.md` 和 `backend/acceptance.md`。

## 讲笑话任务运行诊断

修复 `view` 在可选 Agent 会话缺失时中止运行的问题。模型工具参数格式错误或输出截断时，错误原因会出现在运行记录与聊天流。离线全量回归 109/109，空闲后已通过 `project-launcher` 部署。见 `backend/acceptance.md`。

## 2026-12-08 · 成员查询与命令帮助

新增 `/list_agent` 查询当前会话名单，扩充 `/help` 的命令语法、示例和执行规则。两条查询只追加系统回显，运行中的 Agent 继续工作。正式 CLI 专项 11/11、全量 107/107。详见 `backend/acceptance.md`。

## 2026-12-08 · 正式会话接入百智云

`project-launcher` 改为加载工程配置 `backend/config.teamharness.json`。新建会话可选 `DeepSeek-A` 和 `DeepSeek-B`，继承系统提示词、11 个团队工具以及百智云 `deepseek-flash`。既有离线 Agent 和会话保留。凭据使用服务端固定引用，缺失时报告 `missing_credential`。通过正式 CLI 在隔离会话收到真实回复，`browser-use` 确认两个预设已出现在正式页面。详见 `backend/acceptance.md`。

## 2026-12-08 · 持久化团队会话

顶部可以选择 Agent 预设创建空白会话，以及在会话间切换。默认历史继续使用原数据库，其他会话各自持久化业务数据和运行记录。登记配置中的 A、B、C 使用离线占位 profile。正式专项 3 组、全量回归 105 组通过，前端构建通过，`browser-use` 已验证创建和切换。详细证据见 `backend/acceptance.md`。

## 2026-12-08 · 正式工程目录定为 ~/Documents/TeamHarness（已执行本机验收）

老板明确 `~/Documents/TeamHarness` 才是正式工程目录，且启动配置不留在 Fuhua。工程从 `Fuhua/project_agent_team_harness` 迁到该目录；旧名引用、README、backend 文档、测试与候选文件同步更新，`tmp/real-20261208/config.json` 的 `workspace` 指向新位置。

启动配置和运行态改放工程内 `doc_project_startup/projects.json` 与 `doc_project_startup/runtime/`；Fuhua 的 `doc_project_startup/projects.json` 已移除本工程项。`project-launcher` 的 workspace 指向 `~/Documents/TeamHarness`，并新增可选 `path` 字段（工程目录可与 workspace 不同），其余单实例、端口归属与入口身份校验不变；工程名校验也不再强制 `project_` 前缀。

唯一桌面按钮 `~/Desktop/start_projects/TeamHarness.command` 已按新 workspace 重装，旧按钮删除；服务 PID 66000，`http://127.0.0.1:8765/` 返回 200，页面与原语链实测可用。

复跑：`accept --stage all` **102/0**（`tmp/accept-8No8Rr/report.json`），`accept --stage V9` **10/0**（`tmp/accept-ZB1zOO/report.json`）。真实模型证据仍在 `tmp/real-20261208/`；迁移后未重跑真实端点。未提交 git。

## 2026-12-08 · 真实模型尝试（baizhi / deepseek-flash）

老板授权用 baizhi 网关 + `deepseek-flash` 做真实尝试。配置在 `tmp/real-20261208/config.json`，凭据只走 `env:BAIZHI_API_KEY`，不写盘。第一次配置 `tools: []`，`TeamService` 把全部原生工具过滤掉，模型于是把调用写成 XML/DSML 正文；由此新增团队运行前置检查：缺少任一原生工具即 `tools_not_granted` 快速失败，不再让模型伪造调用。

逐轮修复真实暴露的问题：①`view` 只认 `action=query`，模型用 `search/read` 连续被拒；改为 action 可省略并接受 query/search/read/view。②`kinds` 只认原始流类型，模型传 `item/chat` 得到空结果；增加 task/item/event/chat/message/agent 分组。③`satisfy_item`/`review_item` 只写流不唤醒对方，复核会停在等待态；改为派发核查者/申请人。④`team_task`/`team_event` 增加 read→get、search→list、edit→update 别名。

最终干净结果（`tmp/real-20261208/result-tools4.json`、`tools4.sqlite`）：`T-0001` done；`E-0001` done(rev4, spec 588 字)、`E-0002` done(rev3, spec 155 字)；`R-0001` A→B、`R-0002` B→A 均 passed，无自审；12 个会话全部 `ended`，无 tool_error/turn_limit；真实点对点、reply、群聊 speech、handoff 均出现。调参：`max_turns=8` 的全员广播曾出现 3 个 turn_limit，提高到 12 并定向 A/B 后复跑正常；单次约 5 分钟。

浏览器真实模型：临时把启动映射指向 `tmp/real-20261208/config.json` + `tmp/real-20261208/http.sqlite`，经 `http://127.0.0.1:8765/` 走 `/new_task ... @A @B`；A 建 E-0001/E-0002、点对点请 B，B 逐条审查，A 发起 R-0001，B 裁决通过，用户 `/satisfy_task T-0001`。7 个会话全部 `ended`；`T-0001` done、`E-0001` done(rev7)、`R-0001` passed、`E-0002` 保持 proposed（计划状态未结）。这次又暴露 `team_task`/`team_event` 的 `update` 静默忽略 `status`（A/B 反复置 done 只增 revision），已改为显式 `arguments` 错误。验收后启动映射已恢复 `backend/config.example.json` + 正式库，服务 PID 61960、`can_run=false`。

回归：V7 4/0（`tmp/accept-3g21JP`）、V8 4/0（`tmp/accept-P0bNdz`）、V9 10/0（`tmp/accept-4ZhSjU`）、all 102/0（`tmp/accept-iSkN6K`，status 守卫后复跑）。边界：真实模型已在进程内与浏览器/HTTP 两处验证；未验多用户并发与模型事实正确性。

## 2026-12-08 · Agent 工具成员校验与 100 组回归

补上 Agent 侧与用户原语一致的成员边界：`team_task.update.participants`、`team_event.create/update.assignee`、`send_message_to_team_member.targets` 指向非成员时统一返回 `targets` 错误，避免 Agent 把任务或消息派给不存在的人。V9 新增“Agent 工具拒绝未知成员”，覆盖事项、任务与点对点三条通路。

正式回归：`accept --stage V9` 9/0（`tmp/accept-f9kESK/report.json`），`accept --stage all` 100/0、退出 0（`tmp/accept-nQOUty/report.json`）。README、API、workflow、acceptance 已同步；未请求真实模型，未改动正式库，未提交 git。

## 2026-12-08 · V2 原语闭环与纯聊天前端（已执行本机验收，待独立复验）

老板要求 Agent 增删属于 session 层，不再单独开“新建任务”窗口；所有用户操作收进聊天框原语。已完成：

- `backend/commands.mjs`：解析 `/new_task`、`/satisfy_task`、`/event`、`/add_agent`、`/remove_agent`、`/help`；`@提及`只从命令结尾连续段解析，正文中的 `@` 保留。`/new_task` 支持 `标题 | 目标 | 验收`，未写分段时首行自动作标题。
- `backend/ledger.mjs`：新增 `ledger_roster` 动态成员；`addAgent`/`removeAgent` 广播 `agent_added`/`agent_removed`；`preload` 让 Agent 看到成员变化。任务与事项仍解耦。
- `backend/team-service.mjs`：成员改为动态 `roster()`；`command()` 统一执行原语，内部签发并消费授权；队列从 `Set` 改为 `Map<agent, context>`，点对点消息可携带任务/事项上下文；移除 Agent 时清理队列并中断其会话。
- `backend/runtime.mjs`：新增 `hardStopActor`，只中断被移出成员的会话。
- `backend/api.mjs`：`POST /api/v2/chat` 识别斜杠原语；新增 `GET /api/v2/roster`；`Application.participants` 改为动态 roster。
- `frontend/`：删除新建任务/任务结项弹窗、目标选择器和旧表单函数；界面收敛为一个大聊天框 + 挤压式只读右栏；命令提示常驻输入框上方。
- `backend/tests/v2.mjs`：新增 V9 8 组；`all` 并入 V1–V9。
- `backend/tests/control-ui.mjs`、`routing.mjs`：旧任务控制台断言改为新原语入口、动态成员、无旧弹窗。

真实浏览器首次 `/new_task` 复现一个解析缺陷：正文 `@分配` 被当成 Agent 目标。改为结尾连续 `@` 解析后修复，并补回归。修复后 `accept --stage V9` 8/0、`accept --stage all` 99/0，最新报告 `tmp/accept-hz5P1n/report.json`。

真实 Chrome 走通 `/add_agent @D` → `/new_task`（正文含 `@分配`）→ `/event` 挂 `T-0002` → `/satisfy_task T-0002`（`E-0002` 仍待开始）→ `/remove_agent @D` → `/help` → 检索“原语事项”命中。正式库留有 `T-0001`/`T-0002`、`E-0001`/`E-0002` 作为验收记录，未删除正式数据。未请求真实模型，未验真实 provider 与真实模型协作质量。

## 2026-12-08 · 用户可用界面重做与浏览器验收（待独立复验）

老板明确“要验收用户可用的版本”，不再接受验收台式界面。前端从四面板 JSON 核对台重做为任务优先控制台：任务栈含状态筛选/搜索/新建，主区含任务说明、操作、团队互审逐项理由、用户决定、常驻群聊，配置与会话收进诊断抽屉。保留所有既有 API 与验收测试入口，未改后端。

真实 Chrome 走完用户路径：新建任务、改优先级、未授权提示、授权任务执行得到 `network_denied` 与“已确认停止”、取消回执、两步删除、三轮升级后的 I001/I002 反对理由、页面记录用户决定、群聊 `user → B`、A 交还用户后页面显示“已交还用户”、用户消息恢复 `user → A`、筛选/搜索、诊断抽屉。过程中修三处可用性缺陷：未授权仍显示执行、任务列表每 2 秒整块重绘导致点击失效、焦点停在按钮时刷新被跳过导致交还状态不显示。

正式回归：P7 16/0（`tmp/accept-Kp9dkO`），all 58/0（`tmp/accept-GxHDQn`），退出 0；新增未授权 UI 与列表不重绘回归。浏览器证据在 `tmp/ui-user-acceptance-20261208/`，临时任务已删除，仅保留既有 `UI验收-20261207-A`。未请求真实模型，未做 390px 实机；不能把本机 UI 验收说成真实模型协作通过。

## 2026-12-08 · 类型化路由与共享群聊（P6/P7，待独立复验）

按老板要求把“握手/交还用户/群聊汇报”做成 harness 原生能力，而不是让 agent 自由发挥。`team.mjs` 新增 `stream` 类型化消息流（`chat`／`handoff`）、`routing{next_actor,last_agent,awaiting_user,suspended_by}`、`chat()`、`handoff()`、`userChat()`、`chatContext()`、`consumeNextActor()`；原生工具 `team.chat{text}`、`team.handoff{target,reason}` 绑定发送者，`target` 仅限另一参与者或 `user`，禁止自移交，交还用户期间再次移交返回 `awaiting_user`。执行器在 `awaiting_user` 时拒绝直接 `run`；`GET /api/team/:id` 返回 snake_case 路由及最近 20 条流。

`runtime.prompt()` 支持 `preloaded`（仅 `user` 消息）与持久化 `chatCursor`：讨论/执行启动时注入该 agent 未见过的聊天与移交记录，排除本人来源，重开不重复注入。`api.mjs` 新增 `POST /api/team/:id/chat`（仅 `text`、可选 `target`），`target` 省略自动恢复 `last_agent` 或发往 `next_actor`，`all` 只广播；`runTask` 根据 routing 选择 actor 并消费下一棒。控制台新增“团队群聊”面板、路由下拉、meta 状态与流展示。

正式回归：`accept --stage P6` 21/0（`tmp/accept-CNToN5`），`accept --stage all` 57/0（`tmp/accept-06FCO7`），退出 0。审查另修两处：`GET /api/team/:id` 未映射 `awaiting_user`；控制台“自动”文案与实际不符——`userChat` 省略 target 时忽略 `next_actor`，已改为 `next_actor → last_agent → 首位参与者` 并补回归。真实 Chrome 验收：A 交还用户 → 页面提示恢复最后一棒；用户消息写入共享流并生成 `user → A` 移交，`tmp/chat-routing-ui-20261208/` 存证；临时任务已删。未请求真实模型，UI 与注入传输通过不等于真实模型协作质量通过；聊天不替代三段同意、授权和独立验收。

## 本次会话 · A本机启动与浏览器基本验收

老板明确批准本机界面验收，并仅在本次会话免除同类逐项确认。launcher执行者复用正式登记/唯一按钮，官方install单工程幂等检查及两次打开桌面按钮，PID22720→24052→24156且旧进程均退出；并发start保持单实例。原始证据在tmp/launcher-accept-20261207。服务保留运行，地址http://127.0.0.1:8765/，network=false、tools=[]，无真实模型请求。

独立审查和文档助手均遇服务端会话已满502退出，未把派出算完成。主控接手核对launcher状态并经真实Chrome新建任务，优先级7→9、刷新保存、禁网执行阻塞且明确stopped/pending=0、暂停/恢复排队/取消；正式CLI核同一任务记录，经页面删除本轮测试任务。快照与正式摘要已保存；未改实现/测试或重跑52项回归，不替冻结检验名单签字。

README、backend/acceptance及operations-proposal已同步当前状态。整体仍未验收通过：真实配置仅有占位端点，真实模型、Team模型间互审、完整浏览器交付验收链和390px窄屏未验；下一步先补真实配置与请求范围，再按对应阶段验收。

## 2026-12-07 · G08 R7缩范围依赖首次返修（待独立复验）

Arendt虽独立all两次49/0，追加正式CLI反例证明：只保留独立I002却继承已移除I003的I004依赖。根因是本人把affected整个闭包当成后继实际保留范围。读bk challenge、原库只读正式CLI复现后，原目标rework→claim并限定team／原独立测试／必要摘要；生产只改team三行，按实际retained原条目计算外部依赖。保留项原必需依赖即便请求省略仍保留，原授权、三轮、独立验收及交付版本失效安全门不改。runtime／UI／Hooke代码和accept注册无改动。

新增3项正式CLI回归挂原userDecisionTests入口；修前P7=14/1（accept-FVAKts，唯一R7），修后P7=15/0（accept-cUM5F4），all=52/0退出0（accept-1JqvrG）。覆盖删除下游不误挡独立项、保留下游仍等待、根项必要依赖省略也不清除；交付未独立验收不解锁、自审拒绝、C独立验收后可派发。CLI派发最终禁网报错，I004交付只用注入传输，未发真实API。保留原reviewer证据库及本轮失败报告，不隐藏49绿之外反例。API说明及正式摘要已同步，下一步submit交Arendt差异+all独立复验，真实验收未批准。

## 2026-12-07 · G08 E10用户决定与停止状态（待独立复验）

按老板明确授权只补F01/F02，Euler用新身份e10-decisions领取G08。完整读经验／黑板技能、工程规范及计划E10；先交接口给Arendt，与Hooke确认G07已submit并交回team/accept/正式摘要写锁后施工。三层配置已有profile／会话工具子集／用户控制，未扩配置编辑器或审批平台。

新增受信本机用户decisions API与UI表单：逐项accept/revise/stop、幂等、指定版本、本人身份／理由／材料；不注册原生工具、不改A/B同意、不重置三轮、不把风险接受当事实证明。修改或缩范围建立显式continuation后继，保留外部依赖并从新标准重新讨论及独立验收；停止只阻塞本项及下游。旧证据不继承，依赖交付版本变更也须明确返工。UI展示控制回执和持久停止快照，unknown保留待核对说明，动态字符串用文本节点。

定向验收先发现fixture队列未隔离及配置catalog包装错误，已修正式测试；另真实运行发现runtime安全点只认A/B accepted，最小改为共享授权和关联依赖检查，未改Hooke恢复/停止逻辑。独立新增两个正式测试模块接accept，保留Hooke所有imports/hooks。只跑离线CLI/API及静态DOM，不启动服务、浏览器、真实provider，不安装／下载／读凭据／远端／commit。最终定向结果与剩余缺口见backend/acceptance，完工submit给Arendt统一all及独立复验，不自认证。

末版P7=12/0退出0（tmp/accept-WlImXW/report.json），包含实际静态DOM表单提交→用户decisions API、控制按钮回执与刷新快照，以及外部依赖返工使后继旧交付失效并显式重做。中间版P6=13/0退出0（accept-wtob79），末版新增版本失效断言已通过P7，统一all由独立审查者执行。未把静态DOM说成真实浏览器，未给自己目标verify。

## 2026-12-07 · G07真实崩溃恢复及协议诊断补证（待独立复验）

本身份harness-regression-20261207经bk领取G07，声明只写新tests/recovery、protocol-diagnostics及accept入口/正式摘要；实证缺陷后先note追加runtime/team，不并写。正式CLI P4=7/0（accept-v6eHhS）、P6=8/0（accept-HZ7BWQ，追加前表诊断前），末版all=43/0退出0（accept-lUDLAH）。未修改README/doc验收矩阵/HTML，未启动HTTP/UI或真实模型，未安装/读凭据/远端/commit。

P4真实独立worker分别写前/写后实际SIGKILL，PID44761/44774均close(signal=SIGKILL)后ESRCH；从新CLI重开目标/消息/pending不丢，死进程呈unknown，不盲重放，带实际文件证据reconcile后接续，写次数仍0/1。修复死PID仍显示pending的真实反例（accept-vhq2iB）。文件证据在all目录crash-*/process-evidence.json；未直接写库造崩溃标记，不声称PID复用/断电/全部后代覆盖。

P6复用既有历史编号/改动重确认/三轮/幂等回归；新增CLI逐项错误码/具体ID计数、当前前表、完整task/team/sessions前后不变及合法重试不重复。修复duplicate只报数量（accept-QhYd4p），reply协议诊断在原message附前表，仅授权参与者、无schema重构。backend/acceptance保存正式命令、反例、最终摘要与五文件SHA256，Arendt可独立复跑。

老板已另派Cicero处理用户决策/新标准及UI停止确认，本人不扩范围；G07提交后立即交回team/accept/摘要写锁，下一步由独立审查者复验本目标、Cicero据已交接基线继续。仍有本地未实现，不将所有剩余门槛归L3，不报整体通过。

## 2026-12-07 · 收Arendt R6最终独立结论，G04限定通过（整体未通过）

Arendt实际两次all40/0、退出0，报告tmp/accept-RF41ZL和tmp/accept-Y63JKc；原CzjO32及首次控制的MTURsN旧会话都经正式CLI核对cancel/cancel/pause保pending、unknown/stopped:false，resume退出1。E09记录在方案acceptance.md:332。本agent读取两报告、源代码/断言及E09实际复现结果，实算runtime与boundaries摘要匹配冻结版，补G04第3轮合法required票；bk确认目标完成。不是本人G01自验，不把固定输入与40绿当真实模型、UI或所有故障边界通过。

README和backend正式验收摘要现同步末版结论、版本报告索引与P1–P8离线/未真实验证表；本轮只改这三份文档，未改provider/runtime/tests，L3-A/B候选未动。正式CLI help可用；P7最新复跑6/0、退出0，tmp/accept-s9kmIF。工程六件、.gitignore、CLI/API/UI及候选入口已查存在，正式launcher/唯一桌面按钮、服务/浏览器与真实provider仍未执行；自动可信项目覆盖入口等实际缺口保持披露。G01总目标继续，G03/G05/G06冻结检验尚需合法成员收敛，不force。

## 2026-12-07 · 收R6返修40/0与最终文档范围（等独立回执）

Carver已在G04第3轮submit，仅改runtime和正式边界测试；共享stopState核对active/持久pending，unknown保留工具回执，cancel返回stopped:false并提示核对。其实际P2 5/0（RL1BfT）、all40/0（MCEYM4）均退出0；本人已读报告，不以实施者自测替代独立验收。Arendt已开始末版原CLI反例+all复验，结果尚未回来。

按老板本轮范围，仅同步README/backend/acceptance.md/devlog，不修改provider/runtime/tests或L3-A/B候选。backend正式摘要增版本报告索引、完整八阶段能力及未验项，旧21/25/39组归历史，不再冒作当前全部结果。工程六件、.gitignore、统一CLI、API说明、静态UI与launcher/按钮候选存在；正式launcher登记、桌面按钮、单实例起停与真实provider/UI仍未执行，不以候选代交付。自动可信项目覆盖尚未接CLI，保留为实际缺口。

## 2026-12-07 · Arendt追加R6反例，撤回G04收敛判断（返修中）

Arendt独立all两次39/0、退出0，tmp/accept-MTURsN和tmp/accept-CzjO32；随后经正式CLI在unknown会话追加cancel，返回stopped:true但pendingTools仍含call-1，故已challenge G04。绿报告没有覆盖控制后续，不能外推unknown安全边界闭合。本agent此前限定verify不足以证明该分支，正式README/acceptance现明确G04未通过，保留原报告与反例，不改数据掩盖。

Carver已实际开始R6返修，继续持有runtime及正式边界测试范围；要求不清pending、不把取消受理冒称实际停止，并覆盖未知、执行中与已终止分支。本人只重开G06更新摘要，未修改G04实现；修后再交独立审查。P1–P8目标保持，真实provider/UI、服务与launcher仍未授权未实测，无L3动作。

摘要修订后实际运行统一CLI accept --stage P7，6/0、退出0，tmp/accept-39C0tN/report.json；该既有集合未覆盖R6后续，不作为解除质疑依据。限定工程git diff --check无报错，浏览器/服务未启。

## 2026-12-07 · 收G04交接并限定独立复跑39/0（待Arendt合验）

合法协调者已将bk每人上限调2，Carver原provider-wire身份领取并提交G04。六文件为agent/runtime/team/tools及tests/accept/boundaries；生产exec白名单未扩大，POSIX组停止核验、真实原生Team有限校验返修和跨进程claim增加5组，原34组保留。本agent未修改这些G04文件，读实现与断言后正式CLI all复跑39/0退出0，tmp/accept-LDeU5T/report.json；Carver自测tmp/accept-rarNmX亦39/0。已作G04限定非提交者verify，仍待Arendt合验，不代表G01全过。

Arendt此前G03连续独立all34/0（5QoW6A、mZKKxu），核实队列污染根因修复、两处replacement、Pi原生isError链和产物并verify；其他冻结检验人未全部表态。当前G06仅同步README/API/workflow/acceptance/施工规范，不改实现。普通工具失败停止与原生Team受控校验修复区分，unknown/权限/冒名工具不继续；Windows、脱离进程组后代、全量崩溃并发未验。真实provider、服务、浏览器及launcher仍待L3；P1–P8目标不缩减。经验读回#1073/#1074供适用范围核对，不平行建条。

## 2026-12-07 · G05补用户CLI操作链实证（待独立核验）

正式CLI在tmp/cli-workflow-ISNMz1隔离库完成profile选择、空工具会话保存重开、任务创建/改优先级、原生Team首表与漏答拒绝（版本1/0轮不变）后纠正为v2/1轮；authorized=false使executable=[]、run拒绝。单Agent默认禁网调用退出1并保存error，再次CLI GET可见；额外临时卡片DELETE后列表不含该ID。未绕过入口改数据、未读取key或发真实请求。backend/workflow.md保存可复制步骤、输出摘要与失败修正：初次误取open的interaction_id，正式返回字段是id，修正后沿用同一交互。

G03已submit，原34/0仍待Arendt/provider-wire独立复验；G04交Carver但其claim被max_targets_per_agent=1拦，已正式bk note请求main将上限调2或作机制处置，未换ID/改库绕过。此次文档与入口实证不碰G04实现。真实provider/UI/launcher仍待授权，全部P1–P8不报完成。

## 2026-12-07 · G03用户入口与R1–R4定向返修（待独立复验）

新增已有profile持久选择、普通Agent会话工具子集/继续/核对恢复、Team原任务三段schema与UI讨论入口，复用同Application。死PID且无pendingTools的遗留running也须证据核对再resume/run，不盲重放。R1改显式另一方删除确认，继续省略不确认；R2成功/异常/新记录已知Bearer/sk样式过滤；R3资源词法别名及根对象排他、旧会话任务禁止改目标复用上下文。未改provider。

统一CLI `accept --stage all`先32/2（tmp/accept-UoS5Br）：新fixture污染共享FIFO、edit误传new；根因修复且未跳过。另查出Pi原生schema错误isError未参与失败判定，补停止与一次传输回归。最新34/0、退出0，tmp/accept-rULwOb/report.json。P8改双源文逐项提取/汇总出处与遗漏、文件单处改动重读、既有坏函数先失败后单补丁通过及范围外不变，fixture-evidence.json留实际证据。

G02由Carver实现，按用户授权及bk required作限定独立verify已done；不等于G01通过。Arendt已独立31/0及R1/第三轮并发版本边界，但G03本轮仍待复验。用户新点名运行exec停止、非法原生提交恢复、跨进程claim已建G04交Carver，重叠文件待G03交回后领取，不能继续在G01反复自修。工具multi_agent_v1.send_input当前不可用，用bk备注交接，不用可能挂起的send_message。

正式摘要在backend/acceptance.md，README/API/施工规范同步。未安装、未启服务、未读真实凭据、未调用真实provider、未改远端；真实UI/provider和launcher仍待L3，P1–P8目标保持执行中。

提交前分阶段复验：P6 5/0（tmp/accept-yOhNH8）、P7 6/0（tmp/accept-2JwfNy）、P8 10/0（tmp/accept-IEJT1M），均退出0。JS/HTML本地资源与新增文件空白静态检查通过；git diff --check限定工程无报错。浏览器未复验，不用进程内handler替代真实界面。

## 2026-12-07 · 收敛Carver的provider返修证据（待独立验收）

Carver已提交bk T0001-G02，仅修改provider.mjs及正式tests的provider/accept/integration文件，保留内部team.*；边界wire名称映射覆盖声明、历史与回调，未知名拒绝。本人不改其文件、不代Arendt认证。

本人复跑统一CLI `node project_agent_team_harness/frontend/cli.mjs accept --stage all`，退出0，28组通过0失败，报告tmp/accept-sPqFYs/report.json；新增3组严格wire约束回归。正式摘要backend/acceptance.md更新为返修待独立验收，旧25组仅作历史记录。限定范围git diff --check无报错。未执行真实provider/服务/UI请求或其他L3。

## 2026-12-07 · 发现provider工具命名兼容缺口（待协调返修）

继续按原P1–P8目标核对源码，发现provider将team.open/reply/read原样发送为Chat Completions function.name。本机官方OpenAI SDK类型声明限制名称为字母数字下划线横线且最长64，当前点号不合约束；原25组注入测试未覆盖，不能据此证明真实Team请求可用。正式验收摘要已明确记为未通过项，未改功能、未发真实请求。

已分别告知主线程和独立reviewer，bk T0001-G01追加证据；同目标再次返修涉及blackboard-force更换实施者要求，请主线程协调，不自行重复返修或认证。拟修复范围仅provider名称双向映射和严格wire回归，内部team工具名称与用户协议不变。在线web未取到可读正文，curl官方源码超时；未把失败查询当作查证成功。

## 2026-12-07 · 交付面复核与审查对接（待独立验收）

核对README、backend/API.md、正式验收摘要及frontend的launcher/按钮候选与L3方案均已具备。主动向原独立审查线程提供bk T0001-G01、正式CLI、P6/P8返修和证据位置，保持可接质疑，不自认证。

再次运行统一CLI `node project_agent_team_harness/frontend/cli.mjs accept --stage all`，退出0，25/25通过；原始报告tmp/accept-dPZeRK/report.json，正式摘要同步backend/acceptance.md。本次不改功能代码，不安装、不读真实凭据、不启动服务、不请求模型、不登记launcher或创建实际按钮。下一步仅处理独立审查的具体返修；真实模型与服务/UI检验另待明确L3批准。

## 2026-12-07 · 自查返修Team总交付闭环（待独立验收）

自查发现此前Team只支持已同意条目执行，缺逐项独立验收汇入总验收的完整入口。已在bk T0001-G01转返修再领取并告知审查者；不改变P1–P8目标，不以部分能力当作完成。

补正式API/CLI复用的条目accept/rework及界面入口：每次结果保留执行版本和执行者；条目或依赖改动使旧验收失效；改负责人不能自审；依赖须经独立验收当前版本。仍有未决时只做独立已同意项，全部一致后允许原依赖项执行；全条目通过才进入任务review，再独立总验收。显式返工保留历史及下游失效标记，不自动重放。运行或待停止时不允许改任务释放对象锁；已有互审不沿用旧同意改变原范围。

补P4核心回归：项目说明/确认经验正式接口、拒绝未确认/过长/越界；记录执行PID，另一Runtime不能将活执行伪称已核对，无证据control不提供reconcile捷径，重复取消不表示已停。PID保守阻挡不等于验证所有子进程或撤销工具副作用。

正式CLI `accept --stage all` 25/25通过，原始tmp/accept-T6jpoD/report.json；P8独立7/7，tmp/accept-ADfTAM/report.json。正式摘要在backend/acceptance.md。真实模型、服务和UI仍未验；未执行L3，未获独立通过。

末次UI入口调整后P7含静态3/3，tmp/accept-o20QdM/report.json；限定范围diff无报错。已提交bk第2轮待检验并继续对接审查者；经验#1069记录执行版本/来源及依赖失效的验收原则，非平行用户偏好条目。

## 2026-12-07 · 补正式交付面与L3候选（待独立核验）

按老板要求补backend/API.md（CLI参数、API字段、状态/错误、原生Team入口）、backend/acceptance.md（P1–P8正式结果摘要），README链接以上唯一说明。一次性报告仍在tmp，正式结果与业务数据归backend。

只读核验Node /usr/local/bin/node v24.12.0、Pi core/ai 1.7.0现有完整安装路径；可用PI_MODULES_ROOT移植，但空机不具备依赖，其他版本未实测，不安装。核对正式launcher无本工程登记、桌面按钮不存在；候选8765未登记且本次lsof未见监听，不视为已保留。

修订frontend/launcher.proposed.json为可合入单项的候选（绝对Node/Pi路径、env启动标记、明确file/db/port），增加只供审阅的薄按钮候选，未写桌面。frontend/operations-proposal.md列最小L3-A登记/唯一按钮/单实例起停与L3-B用户自供profile/key引用、单次无工具HARNESS_OK冒烟；两项独立批准，当前均未执行。

已主动联系原审查线程并在bk T0001-G01追加补充范围，保持待检验可返修；没有收到独立通过，不报完成。未改方案正文，未执行L3。

交付面复验：正式CLI `accept --stage P8` 5/5通过，tmp/accept-lmNavK/report.json；新增JSON解析/launcher候选字段及按钮bash语法检查均通过，限定范围diff检查无报错。经验同类检索命中#1066，补记正式摘要归backend/devlog及L3候选审阅偏好，不另建平行条目。

## 2026-12-07 · P1–P8安全可达实现与审查（执行中）

正式入口：`node project_agent_team_harness/frontend/cli.mjs`；`api`复用Application，`accept --stage P1…P8/all`为正式验收。维护测试在backend/tests；每次临时工作区和report.json位于tmp/accept-*。

已实现：显式HTTPS Chat Completions传输、命名配置与权限收紧/脱敏；Pi1.7.0执行循环；文件/受限exec工具；SQLite事务保存消息/工具回执/任务/协议记录；优先级FIFO与依赖/同对象排他；平等角色原生Team三段三轮（集合校验、稳定编号、争议删除不绕过升级、有效轮与重试幂等）；隔离讨论入口及独立已同意部分先执行；复用API的Web控制台。

本地检查：`accept --stage all`，21组通过、0失败（报告tmp/accept-V7bkDx/report.json，注入传输）。JS语法、HTML解析、唯一ID及本地资源、尾随空白通过；限定范围git diff --check无报错（新增文件另由正式静态测试覆盖）。执行器真实使用Pi core、文件fixture真实落盘、代码fixture真实导入断言；这些不等于请求真实模型。

浏览器：chrome-devtools `list_pages` 返回profile已被占用，未连接成功；没有另起浏览器/bridge或服务。真实页面桌面/窄屏及交互全流程未验。project-launcher只读规范后准备工程内拟议登记片段，未改正式配置/桌面按钮、未起服务。

初次工具循环检查发现Pi1.7.0通过system.toolsAdded/toolsRemoved声明工具，已按实际类型适配并测试传输声明；超时DOMException数值code改用name标识。工具超时/中途取消后可能有未知副作用，持久保留待核对操作，不自动重放。

独立审查：已将正式CLI、报告与实现边界交同事，黑板T0001-G01已提交第1轮待检验（检验人fuhua-reviewer-20261207）；未自认证。提交前最终回归21/21，tmp/accept-ykSdSo/report.json；P6独立4/4、P8独立5/5。下一步处理审查质疑、补回归。真实授权endpoint冒烟、服务/按钮实测及完整浏览器流程须L3明确批准；未授权事项不把P1/P7/P8标全验通过。方案doc目录本轮未修改。经验#1068记录Pi1.7.0 ESM与工具增删声明适配。

## 2026-12-07 · P1起步（实施中）

正式授权由计划进入 P1–P8 实施。新工程唯一入口采用 Node CLI，复用本机已安装 Pi agent-core/pi-ai 1.7.0 的 ESM接口。独立入口不重写引擎。没有安装、读取真实凭据、启动服务或真实模型请求。

先完成配置校验、显式 OpenAI Chat Completions 协议适配、最小 Agent 与确定性测试，再向后推进。真实端点和浏览器服务流程另记未验证。

