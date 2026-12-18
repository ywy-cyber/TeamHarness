# 隔离验收与重启

验收的目的是发现 Harness 的调度、消息、权限与恢复问题。不要替 Agent 完成试题，再把产物成功记作 Harness 通过。

## 选择运行方式

| 场景 | 数据和操作 |
|---|---|
| 正式使用 | 按[项目入口](../README.md)启动，保留主库、分库、成员、工作区和历史 |
| 已绑定的 `work` 人工调试 | 仅在明确需要清空该测试会话记录时，使用正式启动器的 `--reset-work-history` |
| 按题目对比不同版本 | 使用独立启动器，每轮新库、新会话和空工作区，上一轮原地保留 |

三者都使用 `127.0.0.1:8765`，不能并行占用。停止服务前检查**所有**会话，不能为启动新测试而打断用户正在进行的工作。

`work` 重置参数放在发布目录之后。脚本会核对固定 UUID、会话名和归档状态，先将分库快照写到 `tmp/acceptance-campaigns/work-debug/<时间戳>/`。存在未结束派发、后台工具、等待、未完成或未取消的目标、未答问题时拒绝清理。通过后删除该会话的消息、上下文、已结目标和问答等记录，保留成员、设置、权限和工作区文件。它不是按名称批量删除，也不适用于任意新建会话。启动失败时核实原因，不要绕过检查。

## 独立批次

1. 从[题库](../tests/manual-acceptance-cases.md)选 Case。准备本地配置与已验证发布目录，确认端口空闲。下面用 `smoke` 批次、`2.1` 题、第 1 轮演示。将 `release` 设为实际路径。

```sh
export HARNESS_ACCEPTANCE_PACKAGE="$release/package"
export HARNESS_ACCEPTANCE_WEB_DIR="$release/web"
node scripts/acceptance-run.mjs smoke 2.1 1
```

2. 启动器已自动执行 `prepare`。在测试实例配置正确人数的 Agent，新建保存会话，工作区精确指向本轮 `tmp/acceptance-campaigns/smoke/2.1/1/work` 的绝对路径。不要使用 `default`，不要与其他会话共用目录。**发送任何消息前**，另开终端绑定新会话：

```sh
export HARNESS_RUST_HTTP_ORIGIN=http://127.0.0.1:8765
node src/interfaces/cli/main.mjs acceptance bind smoke 2.1 1 "$SESSION_UUID"
node src/interfaces/cli/main.mjs acceptance status smoke 2.1 1
```

3. 把 `$SESSION_UUID` 预先设为新会话 UUID。按题库发送 `/goal @成员1 @成员2 目标文本 --non-blocking`，逐个核实 `non_blocking=true`。启动器设置 `TEAMHARNESS_ACCEPTANCE=1`，默认创建非阻塞目标。模型、思考强度和权限以本轮实际设置为准。
4. 在该轮 `runtime/` 查看 `service.log`、`observations.ndjson` 和 `deployment.json`。就绪后约每两分钟采样，`awaiting_bind` 表示尚未绑定。记录派发编号、原始错误、调用参数与实际结果，分别判断调度是否完成、产物是否通过和仍缺什么证据。运行人数为零不代表后台回执已投递。
5. 确认运行与排队已静止、后台工具已结算、轨迹不再变化，再保存快照。旧轮不可覆盖；下一轮使用递增轮号。先封存，后停本轮监督进程，确认端口释放；修复和重建后再启动下一轮。两轮都有快照后才能比较。

```sh
node src/interfaces/cli/main.mjs acceptance snapshot smoke 2.1 1
# 第 2 轮也完成绑定、执行和快照后
node src/interfaces/cli/main.mjs acceptance compare smoke 2.1 1 2
```

快照包括成员、目标、运行摘要、轨迹游标、部署信息及产物清单，不是人工验收结论。异常退出或状态无法核实时保留目录和日志，不伪造快照。`HARNESS_ACCEPTANCE_TIMEOUT_MS` 和 `HARNESS_ACCEPTANCE_PROVIDER_API=baizhi=openai-responses` 只覆盖该轮配置副本；对比时记录差异。

## 联网技能题 3.1

先核实 `free-web-search` 与 `free-web-fetch` 来源、脚本和技能名，参见[配置指南](configuration.md)。[两名示例成员](../configs/news-agents.json) 要求已有 `baizhi-gpt-6-luna` profile 和相应技能。按实际配置调整后逐个提交到测试实例的 `/api/v2/agent-library`。

普通工作区沙箱不能访问宿主网络。只有获准联网和完全访问后，才在独立启动器环境启用 `TEAMHARNESS_ENABLE_FULL_ACCESS=1`，并为测试会话选择完全访问、为成员授予 Bash。否则只验证发现和读取说明，不把联网检索记为通过。

`node --test tests/rust-pi-workspace-permission.test.mjs` 默认做离线权限回归；加 `TEAMHARNESS_TEST_WEB_SKILLS=1` 才运行真实网络技能验证。不要把本轮日志、私有对话、实际配置或凭据提交到源码仓库。
