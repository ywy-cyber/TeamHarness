# P7：写工具真正放开、三档拉开、审计流、workspace 提示词版本化与自我反省

> 状态：**已在 Rust 候选中实现并通过离线自足验收**（`tests/p7-write-tools-and-self-review.mjs`）。
> 现役 Node 应用目录、`configs/teamharness.json`、正式 `8765`、验收台 `59431` 全部未参与。
> 本文只描述 Rust 候选；`docs/harness-permissions.md` 已同步同一口径（§1.1 解释器矩阵）。

## 0. 结论先行

- **三档真正拉开**：`read-only` 禁止写与 exec；`workspace-write` 只能写工作区根内 + 4 条命令白名单；
  `full-access` 可写根外任意路径 + 任意**非交互**绝对路径命令，**并放开 shell 解释器**
  （`bash -c` 可用，对齐 Codex 的 `danger-full-access`；仍不提供交互式 shell 与伪终端）。
  解释器判定解析**完整 argv**，`env`/`sudo`/`xargs` 等包装器与 `find -exec` 都会被递归展开（§9）。
- **full-access 有操作员闸门**：默认关闭。只有宿主被显式启用（启动参数 `--enable-full-access`
  或环境变量 `TEAMHARNESS_ENABLE_FULL_ACCESS=1`）时才 `available:true`；否则 `available:false`、
  原因码 `operator_not_enabled`，且切档直接被拒、实际执行档回落到 `workspace-write`。
- **审计流**：`write`/`edit`/`exec`/`update_workspace_prompt`/`self_review` 的每一次尝试（**含被拒绝**）
  都写一行 `audit_event`，字段 `{session, agent, mode, tool, target, bytes, decision, reason, ts}`；
  读入口 `GET /api/v2/conversations/:id/audit`（宿主 control op `audit_log` 的薄投影）。
- **workspace 提示词可被模型自己改，且版本化**：工具 `update_workspace_prompt`；只能改本会话为
  **本 Agent** 声明的那个文件；每次改动追加一版（v1、v2…），可按版本读回、可回滚，
  回滚也是追加新版本（append-only，不删行）。
- **自我反省**：工具 `self_review`，把结构化反省追加成 workspace 提示词文件的**新版本**，
  返回版本号与 diff 摘要；同一套归属/大小/路径校验，同一套审计。
- **口径 B / 语义 A 未变**：新功能只写进 Rust 候选；档位是副作用上限，profile 是启用清单。
  两个新工具同样受 `profile.tools` 上限约束 —— profile 没授就不发放，这是正确行为。

## 1. 三档行为矩阵（实现位置：`permission-policy/src/lib.rs` + `team-runtime-host/src/chat_tools.rs`）

| 档位 | 写路径 | exec | 工具集 |
|---|---|---|---|
| `read-only` | 禁止（`write`/`edit`/两个提示词工具都不授予） | 禁止 | 只读工具 |
| `workspace-write` | 仅工作区根内；绝对路径、`..`、符号链接、硬链接、越界全拒（`workspace_write.rs`） | 默认白名单 4 条：`/bin/pwd`、`/bin/echo`、`/usr/bin/true`、`/usr/bin/false` | 写工具 |
| `full-access`（别名 `danger-full-access`） | 根外路径可写（`full_access.rs`：父目录必须存在、叶子 `O_NOFOLLOW`、多硬链接拒、单文件 ≤20000 字节） | 任意**绝对路径**命令，不再查白名单；**解释器放开**（`bash -c`、`env … bash -c` 可用）；`-c`/`--command` 在**非解释器**命令上仍 `exec_denied`；stdin 恒 `/dev/null`、不开 pty、5 秒超时、输出 ≤20KB | 写工具 |

- 落点对照：
  - 档位判定/准入/`available_modes`/exec 策略：`src/prototypes/permission-policy/src/lib.rs`（唯一实现）
  - 宿主适配（切档事务、`effective` 回落、授予集合）：`team-runtime-host/src/permission.rs`
  - 写/编辑/exec 的实际分支：`team-runtime-host/src/chat_tools.rs`（`write_tool`/`edit_tool`/`exec_tool`）
  - 根内写：`team-runtime-host/src/workspace_write.rs`；根外写/读：`team-runtime-host/src/full_access.rs`
- `full-access` 的根外写只经 `full_access` 一个模块；宿主的其它写路径仍走工作区根 fd，不会因为
  档位放开而绕过路径校验。
- `read` 工具仍只在工作区根内（本任务未放开读根外；如需放开是下一件事）。

### 1.1 操作员闸门

```text
宿主启动:  teamharness-team-runtime-host <db> <worker> ... --enable-full-access
或         TEAMHARNESS_ENABLE_FULL_ACCESS=1 teamharness-team-runtime-host <db> <worker> ...
```

- 参数的优先级高于环境变量；两者都没有 = 关闭（默认）。
- 闸门关闭时：
  - `GET …/permission` 的 `available_modes[full-access]` = `{"available":false,"code":"operator_not_enabled",…}`；
    响应里另有 `full_access: {enabled:false, reason:"operator_not_enabled", enable:"--enable-full-access"}`；
  - `PATCH …/permission {"mode":"full-access"}` 被拒，错误 `permission: full-access 需要操作员显式启用（operator_not_enabled）`；
  - 库里即便残留 `full-access` 存储值，`permission::effective` 也会把执行档回落到 `workspace-write`
    （响应里带 `stored_mode` 与 `mode_clamped:true`，不静默）。
- `serve-runtime` / `serve-operations` 自己算同一份闸门，并把 `--enable-full-access` 显式传给每个子宿主。

## 2. 审计流

- 表（会话库内，宿主启动时幂等建表）：`audit_event(id, session, agent, mode, tool, target, bytes, decision, reason, ts)`。
- 唯一写入点：`team-runtime-host/src/audit.rs`。宿主 `chat_tools` 的每个写类工具在**副作用之后、返回之前**
  落一行；拒绝路径在同一处落 `denied`。写不进审计则整次调用返回 `audit` 错误（不静默丢审计）。
- `decision ∈ {allowed, denied}`；`bytes` 为实际落盘/输出字节，拒绝时恒 0；`reason` 是错误码（允许时为空）。
- 读入口（**`http.rs` 未改**）：
  - `GET /api/v2/conversations/:id/audit?after=<id>&limit=<1..500>`
  - `GET /api/v2/audit`（= default 会话）
  - 实现在 `r5-sealed-api/src/runtime.rs` 的路由 + 宿主 control op `audit_log`
    （读投影在 `team-runtime-host/src/audit.rs::list`）。
- 回执形状：`{"session":"default","events":[{…}],"next_cursor":<最后一条 id>}`，按 `id` 递增分页。

## 3. workspace 提示词可被模型修改 + 版本化

- 归属来源**唯一**：`conversation-config:<session>` 的 `workspace_prompt[agent]`。
  会话没有显式配置、本 Agent 没有声明、声明指向别人的文件、声明是 harness 层文件名、
  文件名不是单段 basename（含 `..`/`/`），一律显式拒绝。
- 保留名（任何会话都不许指、更不许改）：`harness_system_prompt*`、`harness-system-prompt*`。
  模型无法改到宿主层的 `team-runtime-host/harness-system-prompt.mjs`（它不是 workspace 文件，
  且不在这条写路径上）。
- 大小上限沿用 `agents_md`：**10000 字符（UTF-16 计）**，超限 `output_limit`。
- 版本表：`workspace_prompt_version(id, version, session, agent, filename, content, kind, reason, ts)`，
  唯一索引 `(session, agent, filename, version)`，**append-only**。
- 工具 `update_workspace_prompt`（入参 `{content, reason}`）：整篇替换本 Agent 的那个文件，
  返回 `{applied, version, filename, kind:"update", chars, bytes, diff}`。
- 按版本读回 / 回滚（宿主 control op，HTTP 是薄投影）：

| 操作 | HTTP | control op | 回执 |
|---|---|---|---|
| 列版本 | `GET …/agents/:agent/workspace-prompt` | `workspace_prompt_versions` | `{session, agent, filename, versions:[{version,chars,kind,reason,ts}], current_chars}` |
| 读某版 | `GET …/agents/:agent/workspace-prompt/versions/:version` | `workspace_prompt_version` | `{version, agent, filename, content, kind, reason, ts}` |
| 回滚 | `POST …/agents/:agent/workspace-prompt/rollback` `{version, reason}` | `rollback_workspace_prompt` | `{applied, version:<新版本>, kind:"rollback", restored_from:<旧版本>, diff}` |

- 回滚不删历史：把旧版本正文写成**新版本**，所以文件内容回到 v1、版本号继续递增（实测 v1→v2→回滚得 v3）。
- 版本读取只要求归属声明与版本表，不要求宿主持有工作区根（运维只读模式也能查）；
  回滚需要工作区根（要落盘）。

## 4. 自我反省工具

- 名称：**`self_review`**。
- 入参：`{observations: string[], prompt_rules: string[], reason: string}`；
  每条 ≤2000 字符、每个数组 ≤32 条、至少一条观察或一条规则、`reason` 1..=2000 字符；
  未知字段一律 `arguments`。
- 语义：宿主把本轮反省追加成 **本 Agent workspace 提示词文件的新版本**，小节标题
  `## 自我反省 · <agent> · <UTC 时间戳>`，下分 `### 观察`、`### 提示词规则`，末尾写 `原因：…`。
- 回执：`{applied:true, version:<新版本号>, filename, kind:"self_review", chars, bytes, diff:{added_lines, removed_lines, common_prefix_lines, chars, delta_chars, preview}}`。
- 校验与 3 完全同源（同一 `workspace_prompt::target/commit`）：不能改 harness 层、不能改别人的文件、
  不能写白名单外路径、超 10000 字符拒绝；每次调用（含拒绝）都落一条审计（`tool=self_review`）。
- 追加后总量超过 10000 字符时整次拒绝（`output_limit`），不会截断半篇。

### 4.1 `self_review` 的前置条件与错误码（workspace-write）

`self_review` 不是"有写权限就能写"：它必须先把反省落到一个**已声明的目标文件**。判定链
（`src/prototypes/team-runtime-host/src/workspace_prompt.rs::filename`，`self_review` 与
`update_workspace_prompt` 共用）：

1. 档位先决定工具是否被授予：`read-only` 不授予；`workspace-write` / `full-access`
   仍要求 profile 或成员设置显式列出 `self_review`（`chat_tools.rs::authorize_tool`）。
2. 会话必须有 `conversation-config:<session>` 显式配置；**fallback（没配置）不算**。
   缺失 → `prompt_target_missing`。
3. 配置里必须为该 Agent 声明 `workspace_prompt[agent]`。缺失 → `prompt_target_missing`。
4. 声明必须是单段 basename（无 `/`、无 `..`）→ 否则 `path`。
5. 不能指向 harness 层保留名，也不能与其他 Agent 共用同一文件 → `tool_permission`。
6. 文件本身可以**尚不存在**：首次 `self_review` 会创建工作区根内的该文件并从 v1 起版本化。
   宿主要持有工作区根；没有根 → `tool_permission`。

结论：**workspace-write 下 `self_review` 确实必须先声明提示词文件**。旧实现把"没声明"也报成
`tool_permission`，会让模型/前端把它误读成"档位不够、没法写"；现在拆成
`prompt_target_missing`（还没声明目标），保留 `tool_permission` 表示"声明了但不允许"。
前端 `session-admin.tsx` 的错误码标签已补 `prompt_target_missing`。

## 5. 语义 A：profile 是启用清单

两个新工具与 `write`/`edit`/`exec` 同属"写类工具"，因此：

- `read-only` 档不授予；
- `workspace-write`/`full-access` 档**仍需 profile（或成员设置）显式列出**它们，
  否则不会出现在 `granted_tools` 与模型可见工具表里。
- 现役 `configs/teamharness.json` 的 profile 只授了团队工具，因此**这份配置下不发放新工具**；
  要在某个 profile 上启用，需由操作员把 `update_workspace_prompt`、`self_review` 加进该 profile 的
  `tools`（或成员设置）。这是语义 A 的正确表现，不是缺陷。

## 6. 模型可见工具表

`team-runtime-host/chat-tools.mjs` 增加了两个工具定义（仍需 `grantedTools` 授过才出现）：

```text
update_workspace_prompt {content, reason}
self_review            {observations[], prompt_rules[], reason}
```

宿主侧执行在 `team-runtime-host/src/chat_tools.rs::prompt_tool`，与 Node 的注册表同源授入：
模型看得到 ⇔ 宿主闸门放行。

## 7. 验收（自足，不拿 Node 当 oracle）

```bash
# 三个 crate 的单元测试（纯 Rust，无 Node）
CARGO_TARGET_DIR=$PWD/tmp/p7-target cargo test --offline --locked --manifest-path src/prototypes/permission-policy/Cargo.toml
CARGO_TARGET_DIR=$PWD/tmp/p7-target cargo test --offline --locked --manifest-path src/prototypes/team-runtime-host/Cargo.toml
CARGO_TARGET_DIR=$PWD/tmp/p7-target cargo test --offline --locked --manifest-path src/prototypes/r5-sealed-api/Cargo.toml

# 端到端（Node 只建夹具库与起子进程，断言全在 Rust 宿主/落盘/库内审计）
node tests/p7-write-tools-and-self-review.mjs
```

| 验收项 | 实测证据（`tests/p7-write-tools-and-self-review.mjs` 输出） |
|---|---|
| ① 三档 × 写路径矩阵 | 根内 write/edit 成功；workspace-write 下根外 write 被拒（`path`）；full-access 下根外与嵌套目录 write 成功；`/bin/pwd` 成功、`/bin/ls` 在 workspace-write 被拒而在 full-access 成功；`/bin/bash -c` 在 read-only/workspace-write 被拒（`tool_permission`）、full-access 成功（`hi`）且落 allowed 审计 |
| ② 操作员闸门 | `available=false`、`code=operator_not_enabled`、切档报 `permission: full-access 需要操作员显式启用（operator_not_enabled）`、根外 write 仍被拒 |
| ③ 审计流 | 14 行写类审计与 14 次尝试逐一对应（顺序/工具/判定/原因一致），10 个字段齐全，`mode` 覆盖 `workspace-write` 与 `full-access` |
| ④ 越权改提示词 | harness 层 / 别人的文件 / 越界路径三次尝试全部 `tool_permission`，审计 target 分别记下 `harness_system_prompt.md`、`SHARED.md`、`../ESCAPE.md`，B 的文件与 `SHARED.md` 均未被创建/改动 |
| ⑤ 版本化与回滚 | v1 → v2，按版本读回 v1 与写入内容一致，回滚生成 v3 且文件回到 v1 内容 |
| ⑥ self_review | 新版本 v4（`kind=self_review`），正文含 `## 自我反省 · A · <时间戳>`，审计在案 |
| ⑦ GET 读入口 | 真实 HTTP：`GET /api/v2/conversations/default/audit` 返回 14 行；`GET …/workspace-prompt` 返回 v1/v2/v3/v4；`GET …/versions/1` 返回 v1 正文 |

## 8. 边界与未做

- **没有 OS 沙箱**：`full-access` 的"任意非交互命令"靠 `stdin=/dev/null`、不开 pty、5 秒超时、
  20KB 输出上限实现；`full-access` 已放开解释器（对齐 Codex danger-full-access），
  因此**不声称能约束任意命令的副作用**。read-only/workspace-write 的解释器硬拒绝仍有效。
- **没有 approval policy**：exec 没有逐条审批，只有档位 + 操作员闸门。
- `read` 工具未放开根外读。
- 闸门关闭时残留 `full-access` 存储值只会被"回落"处理，不会自动改写库内存储值。
- 审计表与版本表是宿主启动时新增的，旧库无需迁移（`CREATE TABLE IF NOT EXISTS`）。
- 本任务未改 `r5-sealed-api/src/http.rs`，未动冻结目录，未起停 `8765`，未触碰 `59431`。

## 9. 加固（2026-12-10）

老板拍板：`full-access` 档**放开 shell 解释器**（允许 `bash -c`），对齐 Codex 的
`danger-full-access`；`read-only` / `workspace-write` 继续拒绝。本节记录四项加固与实测。

### 9.1 full-access 放开解释器，另外两档仍拒

| 档位 | `/bin/bash -c 'echo hi'` | `/usr/bin/env /bin/bash -c …` | 错误码 |
|---|---|---|---|
| `read-only` | 拒绝 | 拒绝 | `tool_permission` |
| `workspace-write` | 拒绝 | 拒绝 | `tool_permission` |
| `full-access` | **允许**（stdout=`hi`） | **允许** | — |

解释器被拒时三档只用 `tool_permission` 一个码（旧实现里 full-access 与 workspace-write
都是这个码，但 full-access 现在不再拒绝）；`-c`/`--command` 在**非解释器**命令上仍是
`exec_denied`，见 §9.4。full-access 仍不提供交互式 shell/pty：`stdin=/dev/null`、5 秒超时、
20KB 输出上限不变。

### 9.2 解释器判定：解析完整 argv（堵间接执行绕行）

唯一实现仍在 `src/prototypes/permission-policy/src/lib.rs`：

```rust
// 把完整 argv 递归展开到最终要执行的命令；None = 静态解析不了（目前只有 env -S）。
pub fn resolve_exec<'a>(command: &'a str, args: &'a [String]) -> Option<(&'a str, &'a [String])>;
// 展开后是否落到已知解释器（含 find -exec 间接执行）。
pub fn interpreter_denied(command: &str, args: &[String]) -> bool;
// 只对 0 号命令名做归一化（去路径、去尾部版本号）判定。
pub fn is_interpreter(command: &str) -> bool;
```

- 包装器清单：`env`、`sudo`、`nohup`、`time`、`nice`、`xargs`、`command`、
  `exec`、`setsid`、`stdbuf`、`timeout`、`doas`、`busybox`。每个包装器按自己的选项表
  跳过选项（短选项簇按"第一个取值项"判断值是否贴在簇里），再取第一个位置参数作为下一层命令，
  **循环递归**（上限 8 层）。
- `env` 额外跳过 `NAME=VALUE`；`env -S/--split-string` 把字符串再拆成 argv、静态解析不了，
  一律按"可能落到解释器"拒绝；`timeout DURATION cmd` 的第一个位置参数是时长；`xargs` 无命令时
  等价 `/bin/echo`（安全）；`command -v/-V` 只查询不执行。
- `find` / `gfind` 的 `-exec`、`-execdir`、`-ok`、`-okdir` 谓词同样递归判定到 `;`/`+`。
- 解释器名按 basename 小写并去掉尾部版本号后比对：`sh/bash/zsh/dash/fish/ksh/csh/tcsh/pwsh`、
  `python/node/perl/ruby/php/lua/deno/bun/rscript/osascript/tclsh/expect`。
  因此 `python3.12 -c`、`Rscript -e` 都算解释器入口。

绕行样例与结论（`permission-policy` 单测 `interpreter_resolution_unwraps_the_full_argv`
逐条断言；`wrapper_samples_are_denied_outside_full_access` 断言前两档一致 `tool_permission`、
full-access 放行）：

| argv | 解析结果 | read-only | workspace-write | full-access |
|---|---|---|---|---|
| `/bin/bash -c 'echo hi'` | interpreter | 拒 | 拒 | 放 |
| `/bin/sh -c id` | interpreter | 拒 | 拒 | 放 |
| `/usr/local/bin/python3 -c …` / `python3.12` | interpreter | 拒 | 拒 | 放 |
| `/usr/bin/node -e …` | interpreter | 拒 | 拒 | 放 |
| `/usr/bin/perl -e …` | interpreter | 拒 | 拒 | 放 |
| `/usr/bin/env /bin/bash -c …` | env → bash | 拒 | 拒 | 放 |
| `/usr/bin/env -i bash script.sh` | env → bash | 拒 | 拒 | 放 |
| `/usr/bin/env FOO=bar bash` | env 跳赋值 → bash | 拒 | 拒 | 放 |
| `/usr/bin/env -S 'bash -c id'` | 拆串，无法静态解析 | 拒 | 拒 | 放 |
| `/usr/bin/sudo -u root bash -c …` | sudo → bash | 拒 | 拒 | 放 |
| `/usr/bin/sudo -uroot bash` | 短选项簇带值 → bash | 拒 | 拒 | 放 |
| `/usr/bin/nohup bash -c …` | nohup → bash | 拒 | 拒 | 放 |
| `/usr/bin/time -o /tmp/x bash -c …` | time → bash | 拒 | 拒 | 放 |
| `/usr/bin/nice -n 5 bash -c …` | nice → bash | 拒 | 拒 | 放 |
| `/usr/bin/xargs bash -c …` | xargs → bash | 拒 | 拒 | 放 |
| `/usr/bin/timeout 5 bash -c …` | timeout 跳时长 → bash | 拒 | 拒 | 放 |
| `/bin/command bash -c …` | command → bash | 拒 | 拒 | 放 |
| `/usr/bin/setsid bash -c …` | setsid → bash | 拒 | 拒 | 放 |
| `/usr/bin/stdbuf -o L bash -c …` | stdbuf → bash | 拒 | 拒 | 放 |
| `/usr/bin/doas -u root bash -c …` | doas → bash | 拒 | 拒 | 放 |
| `/usr/bin/env sudo -u root bash -c …` | env → sudo → bash | 拒 | 拒 | 放 |
| `/usr/bin/find . -exec bash -c … ;` | find -exec → bash | 拒 | 拒 | 放 |
| `/bin/echo bash` | 不是包装器 | 拒（无 exec） | 放（白名单） | 放 |
| `/usr/bin/xargs`（无命令） | 等价 echo | 拒 | 拒（不在白名单） | 放 |
| `/bin/command -v bash` | 只查询 | 拒 | 拒（不在白名单） | 放 |

注意：`read-only`/`workspace-write` 下包装器本来就大多不在白名单里；递归解析的意义是
**不依赖白名单**（白名单是另一层，且 full-access 不查白名单），并且让拒绝原因稳定为
`tool_permission` 而不是被命令名骗过。

### 9.3 拒绝也落审计

- 工具类拒绝（`write`/`edit`/`exec`/`update_workspace_prompt`/`self_review`）原本就在
  `chat_tools::audited` 里落 `denied` 行；本次未改。
- **切档被拒**补审计：`control.rs` 的 `restrict_permission` 在 `permission::restrict` 返回
  `Err` 时写一条 `audit_event`，`tool="permission"`、`agent="user"`、`mode=当前生效档`、
  `bytes=0`、`decision="denied"`、`reason=错误码`
  （非法 patch → `permission`；闸门关闭 → `operator_not_enabled`；代次失配 → `control_stop`）。
  `target` 记本次 patch 的 JSON。审计写失败**不覆盖**原始拒绝原因，调用方仍拿到权限错误。
- 实测：闸门关闭宿主上 `PATCH /permission {"mode":"full-access"}` 与别名各一次被拒 →
  `audit_log` 恰多 2 行 `tool=permission/decision=denied/reason=operator_not_enabled`；
  业务状态（`records`/派发/成员状态/会话）零变化。

### 9.4 错误码口径（写进文档的部分）

| 场景 | 错误码 |
|---|---|
| 解释器被拒（`read-only` / `workspace-write`，含包装器间接执行） | `tool_permission` |
| `-c` / `--command` 出现在**非解释器**命令上（三档一致） | `exec_denied` |
| 解释器在 `full-access` 下 | 不拒绝（可执行成功，失败才是 `exec_failed`） |
| 非绝对路径 / 参数超限 / NUL | `arguments` |
| 不在白名单（仅 `workspace-write`） | `tool_permission` |
| 命令退出码非 0 / 超时 / 输出超限 | `exec_failed` / `tool_timeout` / `output_limit` |

`-c` 的错误码历史原因：早先 `-c`/`--command` 是"解释器入口"的粗判据，对所有命令生效；
现在解释器判定解析完整 argv 后，`-c` 只在非解释器命令上保留 `exec_denied`，作为
"这个命令不接受这种参数"的显式拒绝，而不是权限拒绝。

### 9.5 `stored_mode` / `mode_clamped` 暴露到状态读入口

- `policy::modes_payload` 不知道存储值，两个字段由适配层补：宿主
  `permission::state`（control op `permission_state`）、`permission::conversation_state`
  （`restrict_permission` 响应）、`r5-sealed-api/src/web_reads.rs::permission`
  （`GET /api/v2/conversations/:id/permission`）。
- 两个字段**恒存在**（不再只在回落时出现）：
  - `stored_mode`：会话库 `conversation-permission` 的值（未设置 = 缺省 `workspace-write`）；
  - `mode_clamped`：`stored_mode != 实际生效档`，即是否因操作员闸门关闭而回落；
  - 顶层 `mode` 仍是**实际生效档**，`exec` / `granted_tools` / `available_modes` 都按它算。
- 实测：开闸时 `stored_mode == mode` 且 `mode_clamped=false`；库内残留 `full-access`、
  闸门关闭时 `mode=workspace-write`、`stored_mode=full-access`、`mode_clamped=true`，
  HTTP 读投影同值。

### 9.6 工具拒绝不得把运行与派发一起打断

旧链路（验收台 59431 实测）里，`self_review` 在未声明文件时被拒 → Pi worker 把该错误当成
不可恢复的工具失败，运行以 `status=error` 结束、worker 退出码 1 → Rust 宿主 `reap()` 把
派发标成 `needs_check`。`team_dispatch` 的认领 SQL 把同一 Agent 的 `claimed`/`needs_check`
视为未完成的先前工作，后续 `pending` 永远认领不到；而运行循环里没有"核对 needs_check"的
收尾入口，于是第二条消息连跑都不跑。

修复口径（分工明确）：

- **拒绝本身是可恢复的工具结果**：`chat-tools.mjs` 对 `self_review` /
  `update_workspace_prompt` 的 `prompt_target_missing`、`tool_permission`、`path`、
  `output_limit`、`arguments` 标记 `recoverable:true`；只有 `audit` 失败仍不可恢复。
- **显式收尾优先于"未原地重试"**：`agent.mjs::runAgent` 先判定 `terminalTool`
  （`stop_working` 成功），再算 `toolFailed`；Agent 在拒绝后向用户说明并显式收尾时，
  运行正常 `ended`，不再被未修复集合误判为失败。
- `needs_check` 仍保留给真正的未知副作用（worker 崩溃/无回执/provider 失败）；
  这是既有设计：同一 Agent 的后续派发会等人工核对。此路径本轮未改成自动放行。

### 9.7 exec 参数/白名单拒绝后的普通 final（同类问题第二次入口）

验收台重建后实测：A 的四条 `exec`（`ls -la`/`ls .`/`git log -1 --oneline`/`git --version`）
全部 `denied`，reason 是 `arguments`（另有白名单外 `tool_permission`）；A 随后仍成功
`broadcast_to_team`（speech）与 `handoff`，但派发再次进 `needs_check`。

根因不是 `exec` 不可恢复：`chat-tools.mjs` 早已把 `read/write/edit/exec` 的错误标
`recoverable:true`。真正的断点在"recoverable 被当成必须原地重试"：

- `agent.mjs` 把每个 `recoverable` 错误加入 `pendingRepairs`；下一轮普通 final 会先撞
  `ensure(!pendingRepairs.size || stopReason==='toolUse')`。
- `runAgent` 同时把该工具加入 `unresolved`，即使 Agent 已正式发言并 handoff，只要没
  `stop_working`，`toolFailed` 仍为 true → `status=error` → worker 退出码 1 → `reap()` 置
  `needs_check`。所以"有正式回复"和"派发 needs_check"可以同时出现：回复是工具副作用，
  失败是最终状态。

修复口径：

- **副作用之前的拒绝标 `advisory`**：`chat-tools.mjs` 对 `read/write/edit/exec` 与两个提示词
  工具的 `arguments`、`tool_permission`、`path`、`output_limit`、`not_text`、`edit_mismatch`、
  `exec_denied`、`prompt_target_missing` 置 `details.advisory=true`。这类拒绝没有副作用，
  模型可换合法参数重试，也可说明后正常结束。
- **advisory 不进"必须修复"集合**：`agent.mjs` 不再把它加入 `pendingRepairs`/`unresolved`；
  普通 final 与显式 `stop_working` 都能正常 `ended`。`exec_failed`/`tool_timeout`/`audit`
  仍非 advisory；协议类工具失败仍按原规则要求修复。

### 9.8 副作用之后的已知失败：finished + 明确错误码

59431 重建后复验：A、B 都先 `exec`（`denied/arguments`），随后都 `self_review allowed`
（A 落 SCOPE.md v1、B 落 notes.md v1）。A 正常 speech 并 `finished`；B 没有 speech，
派发却进 `needs_check`。B 的 `self_review` 已成功，说明失败发生在"回复之后/收尾阶段"。

旧宿主只按 worker 退出码分流：任何非零退出 → `needs_check`。这会把"已经产生已知副作用
的失败"也当成"未知需人工"，从而卡死后续派发。现在分流为：

- worker 在 stdout 发 `pi_outcome {status, reason}`；宿主记录 `PiReceipt::Failed`。
- 该派发若已有**宿主可见副作用**（`write`/`edit`/`exec`/`update_workspace_prompt`/
  `self_review`/`broadcast_to_team`/`handoff`/点对点/团队账务工具成功过一次），
  宿主把派发置 `finished`，Agent 状态置 `error`，并写一条 `stream(kind='system')`：
  `{"agent","error":<reason>,"status","dispatch_id","session"}`。
- 只有**没有任何副作用**的失败（首次 provider 失败、未落任何工具/消息）仍进
  `needs_check` 等人工核对；`operations::verify` 的启动闸门不变。
- `pi-worker` 的 `reason` 从笼统 `pi_failed` 改为 kernel 错误码（`http_500`、`tool_error`、
  `output_limit`、`turn_limit`、`malformed_tool_arguments` 等），宿主只取冒号前代码，
  不落正文或凭据。
- `broadcast_to_team` / `handoff` 的参数/正文校验失败也在副作用之前，同样标 `advisory`：
  模型可以修正重试或直接说明收尾，不再因一次发言参数错误把整轮判失败。

worker 是**按派发**起的（`start_worker(id)`），不是按宿主复用；同一 conversation 宿主
`claimant_pid` 相同，但 A/B 各自有独立 Node 子进程。A 结束不会带走 B。

### 9.9 现有 `needs_check` 的无损核对（切流前）

`needs_check` 会让 `operations::verify` 拒绝启动。对 59431 的 B（dispatch id=2）可用以下
顺序核对；它**有已知副作用**（`audit_event` B self_review allowed notes.md 636B、
`workspace_prompt_version` B v1），且所有工具都经宿主落账，没有未知写入：

1. 停止服务，确认 host/worker 进程已退出（worker 是 per-dispatch 子进程）。
2. 先备份：对根库和 `harness.sqlite.conversations/*.sqlite` 各做
   `sqlite3 "$db" ".backup '$db.bak-<time>'"`（停止写者后做，避免 WAL 半拷贝）。
3. 只改状态，不删任何历史：
   `UPDATE team_dispatch SET status='finished' WHERE id=2 AND agent='B' AND status='needs_check' AND generation=0;`
   可选把 B 恢复为可派发：
   `INSERT INTO ledger_agent_state(team_id,agent,state,updated_at) VALUES('default','B','idle',<ms>) ON CONFLICT(team_id,agent) DO UPDATE SET state=excluded.state;`
4. 重跑 `node src/interfaces/cli/main.mjs maintenance cutover-audit --db "$db"`，确认无
   `pending/claimed/needs_check` 后启动。
5. 若核对发现**没有**任何 audit/版本/消息证明副作用，或存在工具未知副作用
   （`pendingTools`/unknown），则不要改 `finished`；保留 `needs_check` 走人工核查。

### 9.10 本轮实测与未验证

```sh
$ CARGO_TARGET_DIR=$PWD/tmp/p7h-target cargo test --offline --locked \
    --manifest-path src/prototypes/permission-policy/Cargo.toml
test result: ok. 10 passed; 0 failed

$ CARGO_TARGET_DIR=$PWD/tmp/p7h-target cargo test --offline --locked \
    --manifest-path src/prototypes/team-runtime-host/Cargo.toml
test result: ok. 24 passed; 0 failed

$ CARGO_TARGET_DIR=$PWD/tmp/p7h-target cargo build --offline --locked \
    --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
Finished `dev` profile

$ CARGO_TARGET_DIR=$PWD/tmp/p7h-target node tests/p3-permission-tiers.mjs        → PASS
$ CARGO_TARGET_DIR=$PWD/tmp/p7h-target node tests/r5-rust-permission.mjs         → PASS
$ CARGO_TARGET_DIR=$PWD/tmp/p7h-target P7_BUILD=$PWD/tmp/p7h-target \
    node tests/p7-write-tools-and-self-review.mjs                               → PASS
$ P7D_BUILD=$PWD/tmp/p7d-target node --test tests/p7-dispatch-denial-e2e.test.mjs → PASS
$ P7D2_BUILD=$PWD/tmp/p7d2-target node --test tests/p7-exec-arguments-dispatch.test.mjs → PASS
$ P7D3_BUILD=$PWD/tmp/p7d3-target node --test tests/p7-post-side-effect-failure.test.mjs → PASS
```

`tests/p7-dispatch-denial-e2e.test.mjs` 走真实 `serve-operations` + 本地 HTTPS 假 provider：
首条未声明 → 两条审计 `denied/prompt_target_missing`、派发 `finished`、聊天流有正式回复；
HTTP PATCH 声明 `{A:"SCOPE.md",B:"notes.md"}` 后 → 两条 `allowed`、各生成 v1、
聊天流出现正式回复；第三条消息仍可派发，`dispatch_needs_check` 恒为空。

`tests/p7-exec-arguments-dispatch.test.mjs` 同样走 `serve-operations` + 假 provider：
`exec` 一次空 command（`denied/arguments`）、一次白名单外 `/bin/ls`（`denied/tool_permission`），
随后 speech + handoff + 普通 final；断言派发 `finished`、`dispatch_needs_check=[]`、
Agent 回 idle、聊天流有回复，第二条消息仍可派发。

P7 端到端输出：`/bin/bash -c =hi`、`env → bash -c =env-hi`；workspace-write 下 13 条包装器
样例全 `tool_permission`；审计 28 行（allowed 11 / denied 17），`mode` 覆盖
`workspace-write,full-access`；`GET …/permission` 返回
`mode=workspace-write/stored=full-access/clamped=true`。

未验证 / 未做：

- 解释器清单是**枚举式**，不覆盖任意可执行文件的"内部再起 shell"（例如 `git` 的
  `GIT_SSH_COMMAND`、`make` 的 recipe、`ssh` 的远程命令）；`full-access` 本就无沙箱，
  低两档又受白名单限制，未声称能做完备静态分析。
- `env -S` 采用"解析不了就拒"的保守策略，未做字符串分词。
- 未启用交互式 shell/pty；未做真实模型对 `bash -c` 的调用意愿测试。
- `read-only` 档的解释器拒绝仍在 `exec` 工具授权前发生（返回 `tool_permission`），
  审计行 `tool=exec` 由 `exec_tool` 写，target 是完整命令行。
