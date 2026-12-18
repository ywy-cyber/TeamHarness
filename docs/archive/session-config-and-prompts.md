# 历史：会话级配置与提示词注入（P5）

P5 落地说明。口径 B：只改 Rust 候选（`src/prototypes/**`）与新增测试/文档/示例；
现役 Node 应用（`src/application/**`、`src/infrastructure/**`、`src/domain/**`、
`src/interfaces/**`）与 `configs/teamharness.json` 冻结未动。

## 一、结论先行

| 问题 | 定论 |
|---|---|
| 会话 config 落在哪 | 会话自己的 SQLite `records`，键 `conversation-config:<session>`；`<session>` 在正式 serving 里是 `default` 或保存会话 uuid |
| 真相源 | 会话 config 是权威，`ledger_roster` 是它的投影；启动、成员原语、显式配置写入三处对齐 |
| workspace 文件 | 路径 = 工作区根 fd + 单段 basename；显式声明但读不到 → 显式 `instructions` 失败，不静默降级 |
| agents_md 文本覆盖 | 候选不再读它；文件声明优先（见 §五） |
| 注入顺序 | `system(harness+profile)` → `user[workspace]` → `user[personal]` → 历史 |
| 重建时机 | 每次 provider 出站前从宿主现取并重建，绝不写进 transcript；重复构建幂等 |

## 二、记录位置与结构

- 键：`conversation-config:<session>`。正式 serving 路径中每个会话一个库：默认会话是
  根库、保存会话是 `.conversations/<uuid>.sqlite`；因此同一库内键唯一，`default` 会话的键
  就是 `conversation-config:default`。
- 值（显式白名单，未知字段报 `config: 未知会话配置字段: <name>`）：

```json
{"agents": ["A", "B"], "workspace_prompt": {"A": "AGENTS.md", "B": "TEAM.md"}}
```

- `agents`：必填、非空数组、元素为 1–64 字符且不重复的字符串；存储时排序规范化。
- `workspace_prompt`：可省略（等价空映射）；键必须是 `agents` 的成员，值必须是单段
  basename。校验拒绝：`/`、`\`、以 `~` 开头、`.`、`..`、任何包含 `..` 的名字、NUL/控制字符、
  超过 255 字节。示例见 `configs/session-config.example.json`。
- 实现：`src/prototypes/team-runtime-host/src/session_config.rs`（`validate` / `load` /
  `write` / `reconcile` / `sync_agents` / `workspace_prompt` / `view` / `set` / `migrate`）。

## 三、真相源与同步点

**会话 config 为权威，`ledger_roster` 是投影/派生。** 允许两处暂时不一致的唯一形态是
外部直接改库；出现后按下面的点修复（以 config 为准）：

| 同步点 | 行为 |
|---|---|
| 宿主启动（`serve()` emit `ready` 之前） | `session_config::reconcile`：把 roster 修成 config 的 `agents`；被移除成员的等待、状态与待派发/已认领派发一并清成 idle/discarded |
| `/add_agent`、`/remove_agent` | `member_commands::change` 在同一 SQLite 事务里先改 roster，再 `sync_agents` 把新成员表写回 config（回执带 `config_updated`） |
| `set_conversation_config` | 先按现有 config 修一次 roster（外部漂移无需等重启），再要求 `agents` 与修复后的 roster 完全一致；只改文件声明，成员增删仍只走上面两条原语 |
| `migrate_conversation_config` | 无 config 的旧会话显式固化：`agents` 取当前 roster，文件声明取当前可读的默认候选 |

- config 记录了非法 JSON / 非法结构时：宿主启动**不**改库，只发 `session_config_invalid`
  事件；该会话的 `conversation_config` 读与出站前缀解析显式报 `config` 错误。不因一条坏记录
  让整个服务起不来。
- 启动修复不校验 profile 预设：成员是否配置好模型由派发准入（`provider_config`）判定，
  不把配置仓库和模型配置耦合成第二个真相源。

## 四、workspace 提示词解析

1. 会话 config 存在：取 `workspace_prompt[agent]`；未声明的成员没有 workspace 前缀。
2. 会话 config 不存在（旧会话）：走 fallback，按冻结候选顺序
   `AGENTS.override.md` → `AGENTS.md` → `AGENTS.MD` → `CLAUDE.md` → `CLAUDE.MD` 取第一个
   可读文件；都不存在就不注入 workspace 层（与现役 Node 行为一致）。
3. 读写都从**宿主持有的工作区根 fd** 出发（`WorkspaceRoot` / `root-markdown` 的
   `openat` + `O_NOFOLLOW` + `fstatat`），拒绝绝对路径、`..`、中间目录/叶子符号链接、
   硬链接、设备/FIFO 与换根替换；Node worker 不按路径另开文件。
4. 显式声明但文件不存在 / 不是普通文件 / 符号链接 / 非 UTF-8 / 超过读取上限：
   **显式失败**，错误码 `instructions`（过大为 `context_limit`），本轮不发 provider 请求。
   理由：声明的文件名是操作者的显式契约，静默当没有会让拼错文件名悄悄丢掉整个工作区层。
   fallback 的“文件不存在”仍按旧行为跳过（那不是显式契约）。
5. 上限：内容 ≤ 10000 个 UTF-16 字符（与现役 `project-instructions.mjs` 一致），字节上限
   沿用 `root-markdown` 的 30000；超限报 `context_limit`。
6. 提示词**写工具**（`update_workspace_prompt` / `self_review`）比读路径更严：必须存在
   `conversation-config:<session>` 显式配置，且必须为本 Agent 声明文件；fallback 只决定
   "注入哪篇"，不构成可写目标。缺失时返回 `prompt_target_missing`，与"档位不允许"
   （`tool_permission`）区分；详见 `docs/write-tools-and-self-review.md` §4.1。

## 五、注入身份、顺序与预算

```
system   ← harness_system_prompt（P2，配置顶层） + profile.system_prompt（P2 分段拼接）
user     ← [Workspace prompt: <文件名>]\n<文件内容>
user     ← [Personal prompt: Agent <id>@<version>]\n<personal_prompt>
...      ← 历史 / 预装消息
```

- 两条前缀都由 Node worker 的 `prompt-prefixes.mjs` 构建，经冻结的 `projectRoleMessages`
  钩子插到首个非 system 位；workspace 在前、personal 在后。
- **每请求幂等重建**：worker 在每个 provider 请求的出站拼装处调用一次 `projectRoleMessages`；
  workspace 文本这时才向宿主发 `prompt_request` 现取（宿主从根 fd 重读文件），personal 从
  `agent-role` → agent-library 版本重取。两者都只存在于本次 outbound 副本，不写进
  `agent.state.messages`，因此换轮、下一步派发或将来引入压缩后都不会被吃掉或叠加。
  同一组来源重复构建返回逐字段相同的结果；同一次派发的多个请求各自恰好一对前缀。
- 预算：`JSON.stringify(outbound).length <= max_context_chars`（默认 60000）在插入前缀**之后**
  检查，两条 user 前缀与 system 一起计入；超限 `context_limit`，不发请求。
- 注入只在 provider 出站路径生效；候选离线夹具 `transport` 分支不注入前缀（仅测试用，
  正式 serving 始终经 provider 路径）。
- `agents_md` 文本覆盖（`agent-settings:<agent>.agents_md`）与文件声明并存时：**文件声明优先**，
  候选不读取该文本字段。它保留给现役 Node 会话，候选不把它当第二套工作区内容来源。

## 六、控制协议（宿主）

宿主 control 帧新增（正式 serving 通过 `serve-operations` 启动同一个宿主二进制，因此直接可用）：

| op | 载荷 | 返回 |
|---|---|---|
| `conversation_config` | — | `{session, source:"explicit"|"fallback", agents, roster, consistent, workspace_prompt, files:[{agent,filename,available,chars|reason}]}` |
| `set_conversation_config` | `{config:{agents,workspace_prompt}}` | 读投影 + `changed`（内容相同为 false，幂等） |
| `migrate_conversation_config` | — | 读投影 + `migrated`；已有配置时 `migrated:false` |

P6 已加上 HTTP 读/写端点（`GET/PATCH /api/v2/conversations/:id/config`、
`POST …/config/migrate`），见 `docs/session-config-http.md`。宿主仍是 `serve-operations`
直接 spawn 的 `teamharness-team-runtime-host`，启动参数未变（`--workspace-root` 已有，
无需新增通道）。

## 七、兼容与迁移

- 旧会话（无 `conversation-config:*`）：成员取 roster，文件走 fallback 候选；成员原语只改
  roster，不凭空创建 config。
- 显式迁移：`migrate_conversation_config` 把 fallback 固化成 config（文件声明取当前可读候选；
  没有候选的成员不声明）。
- 已迁移会话：成员原语自动同步 config；`set_conversation_config` 只改文件声明。
- 删除成员会同时删掉它的 `workspace_prompt` 条目（配置键必须属于当前成员）；重新加入后
  需要重新声明文件。迁移是从旧行为切到显式行为的单向动作，重复调用幂等。

## 八、验证（自足，wire 级）

```sh
CARGO_TARGET_DIR=tmp/p5-target ~/.cargo/bin/cargo test --offline --locked \
  --manifest-path src/prototypes/team-runtime-host/Cargo.toml
node --test tests/p5-session-config.test.mjs
```

`tests/p5-session-config.test.mjs` 只驱动候选自身（宿主二进制 + 真实 Pi worker + 本地回环
HTTPS 假 provider），抓**真实出站请求**断言：

1. 首条 `system` 同时含 `【Harness 系统约定` 与 `【Agent 个人提示词`；
2. 其后两条 `user` 依次是 `[Workspace prompt: …]` 与 `[Personal prompt: …]`；
3. 会话 config 指定 `SCOPE.md` 时注入 SCOPE 文本，改成 `GUIDE.md` 后注入文本随之改变；
4. `../escape.md`、`dir/x.md`、`..`、绝对路径等被 `set_conversation_config` 以 `config`
   拒绝；符号链接逃逸在解析处报 `instructions` 且零出站；
5. 同一次派发两次出站请求各恰好一条 workspace + 一条 personal，第三轮历史里不再出现；
   `set_conversation_config` 重写同值返回 `changed:false`，纯构建函数重复调用 deepEqual；
6. 删掉 config 后 fallback 注入 `AGENTS.md`；再移走文件则不注入 workspace、personal 仍在；
7. 启动时 roster 多出的 B 被显式 config `[A]` 修掉；`add_agent`/`remove_agent` 后 config 与
   roster 同步，`conversation_config` 报 `consistent:true`；
8. 用 `serve-operations` 实际传给宿主的 approved-operations 参数（含 session/root 身份、
   `--workspace-root`）再起同一个宿主，manual_run 的两个出站请求同样按
   `system → workspace → personal` 注入，证明改动在 serving 路径可加载、非仅夹具模式。

详见证词：`tmp/p5/wire-evidence.json`（10 个真实出站请求的 role 序列与消息正文）。
