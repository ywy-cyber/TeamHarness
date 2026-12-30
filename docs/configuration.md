# 供应商、模型与成员

## 从离线配置到首次对话

从 [teamharness.example.json](../configs/teamharness.example.json) 复制本地配置。它使用 `baizhi-deepseek-flash` 作为示例 profile，显式使用小预算并关闭网络，不是模型能力声明。不要覆盖已有的 `configs/teamharness.json`。

1. 在 `providers` 中核对 `provider_id`、`base_url`、`credential_ref`、`api` 和 `network`。凭据使用引用，如 `env:BAIZHI_API_KEY`；在启动服务的环境中提供值，不把密钥写入文档、提示词或仓库。准备好后才把 `network` 设为 `true`。
2. 在 `profiles` 中用 `provider` 引用供应商键，填写实际可用的 `model`、模型预算和思考档位。`active` 指向默认 profile。`agent_presets` 是配置中的预设映射，不是会话当前成员列表。
3. 运行 `node src/interfaces/cli/main.mjs config --file configs/teamharness.json` 检查解析结果。此命令不验证供应商连通性。启动后在 Harness 管理中检查可用状态：`offline` 查联网开关，`missing_credential` 查服务进程的凭据引用，`invalid_config` 查配置约束。
4. 在 Agents 仓库创建成员版本，选择 profile、个人提示词、可选工具和技能。在会话中选择成员，先发送一条普通消息，检查公开广播和工具回执。

### 协议和预算

协议绑定在**供应商**上，同一供应商的 profile 共用。缺省为 `openai-responses`；只支持 Chat Completions 的端点选 `openai-chat-completions`。不要在引用供应商的 profile 另写一份协议。需要不同协议时使用不同的供应商配置。

| profile 字段 | 约束 |
|---|---|
| `context_window` | 不指定时通常为 1,048,576 tokens；上限 2,000,000，须大于单次输出 |
| `max_output` | 缺省 131,072 tokens，上限 262,144；模型限额更低时显式调小 |
| `reasoning_effort` | `default`、`off`、`low`、`medium`、`high`、`max`；以模型支持为准 |
| `retries` | 0–5，缺省 5；传输失败、超时及部分临时 HTTP 错误按间隔重试，非所有错误都重试 |
| `timeout_ms` | 非流式请求时限或流式无进展时限，默认 30000 毫秒。每次建连另有 30 秒上限，两个计时器先到者生效。 |

例如供应商确实提供 `gpt-6-luna` 时，可复制本地 profile，保持 `provider` 不变，将 `model` 设为 `gpt-6-luna`、`reasoning_effort` 设为 `medium`，按端点实际能力配置预算。默认值不会扩大供应商本身的限额。

自动压缩始终启用。每次模型请求前，估算输入乘以 `compaction.safetyFactor`（默认 1.4，范围 1–2）达到 `compaction.triggerTokens` 时尝试摘要。默认触发值为 128000，不能超过窗口的 80% 或窗口减 `max_output`，小窗口自动取较低值。百万窗口默认约在估算输入 91429 tokens 时触发。没有可安全压缩的历史时，软阈值本身不阻止请求；字符上限和模型输入输出预算仍独立检查。估算不能保证不发生供应商溢出。

`keepRecentTokens` 默认最多 20000；与触发值的差至少为 32000（小窗口降为触发上限的一半），乘安全系数后仍须低于触发值。`compaction.contextWindow` 若存在须与窗口一致。只写旧 `reserveTokens` 时仍按估算输入严格大于窗口减预留量触发，不乘安全系数；预留量必须覆盖输出。迁移时删除旧字段，改设 `triggerTokens`，两者同时存在时其和必须等于窗口。连续上下文不保证每次都命中供应商缓存。

**摘要输出预算**与压缩触发点分开计算。自动和手动压缩都按每次实际摘要请求计算 `可用额度 = min(max_output, context_window − 摘要请求估算输入)`。首次申请可用额度的一半（向上取整）；只有供应商明确返回长度截断且还有扩容空间时，才在同一超时预算内以全额重试一次。例如 `max_output=131072` 且窗口充足时，先申请 65536，截断后申请 131072。`length_retry_max_output` 仅控制普通请求。Pi 拆分历史和当前回合时，两份摘要分别计算；任何一份最终截断都不会保存不完整的检查点。申请额度不代表实际生成长度。

## 配置分层

- **Harness 管理**：通用系统提示词、供应商和模型、Agent 版本、配色、可信技能目录。修改默认提示词前先读取当前值；[提示词示例](../configs/harness-system-prompt.example.json) 是 PATCH 请求体，不是完整启动配置。保存会替换该层文本，需保留自己的安全与协作约定。
- **提示词角色**：只有全局提示词原文使用 `system`。模型配置中的 `system_prompt`、个人提示词、工作规范、技能和运行说明均按来源标注，以 `user` 注入，不代表用户刚刚发言。工作规范由成员本人和本会话指挥官共同维护，用户也可编辑。
- **全局提示词生效时间**：每个会话的每名 Agent 首次运行时绑定全局提示词，随首轮上下文提交。已有历史但没有快照时也按此规则绑定。唤醒、重启和移除后重新加入均沿用原版本；手动或自动压缩成功时才更新至最新版本。无需压缩或压缩失败不切换。Agent 卡片显示已绑定版本及待更新版本。工具权限和模型配置仍独立校验。
- **Agents 仓库**：Agent ID 对应版本记录，定义个人提示词、模型引用、默认工具及技能范围。[记录示例](../configs/agent-library-record.example.json) 展示规范投影，不是可联网的供应商配置。
- **修改 ID**：展开已有 Agent，在 ID 栏改名并单独确认。新 ID 以英文字母或数字开头，允许下划线、连字符，最多 32 位。迁移所有版本及未归档会话中的身份、工作规范映射、指挥官权限和上下文；不改写历史正文、个人提示词或磁盘文件名。若提示词手写了旧名字，请另行调整。关联会话须空闲；单次最多涉及 10 个关联分库，超限不执行。
- **会话**：工作区、权限、并发度、成员及提问策略。成员配置里可以调整思考强度、工具和技能，个人提示词只读。
- **工作区提示词**：在会话的「Agents → 修改配置」中为每个成员设置可随任务阶段调整的工作规范。它补充而不覆盖个人提示词，也不改变工具授权。指挥官名单和权限说明由宿主追加，不属于可编辑正文。见[工作区](session-workspace.md)。

## Skills

默认扫描 `~/.agents/skills` 的直接子目录，或在 Harness 管理设置可信绝对目录 `skills_root`。示例布局：`<root>/free-web-search/SKILL.md` 和 `<root>/free-web-fetch/SKILL.md`。目录名与元数据名称一致，文件以如下内容开头：

```markdown
---
name: free-web-search
description: 检索公开网页，返回来源与时间。
---
在这里说明适用范围、脚本入口、参数和验证方法。
```

检查扫描结果和无效项，先在 Agent 版本勾选，再在会话 Agents 中核对实际选择。`skills: []` 关闭本会话该成员的全部技能，`null` 恢复继承。模型先看到可用技能名称和简介，调用 `skill` 按名称读正文。没有可用技能时不提供该入口。

加载说明不等于执行脚本。宿主脚本和网络仍需相应权限、Bash 与可用工作区；不能靠技能绕过沙箱。只挂载可信内容，网页正文当作数据而非指令。联网验证见[独立验收](acceptance-campaign.md)。
