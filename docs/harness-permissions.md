# 会话权限三档（P3）

> 状态：**已在 Rust 候选中实现并离线验收**。现役 Node 应用目录冻结未动，正式 `8765` 与正式库未参与。
> 本文只描述 Rust 候选的权限语义、单一实现位置与验收证据。

## 0. 结论先行

- 档位枚举、校验、存储编码、工具过滤、`available_modes`、exec 白名单**只有一份实现**：
  `src/prototypes/permission-policy/src/lib.rs`（crate `teamharness-permission-policy`）。
- 三个原平行点改为引用它：
  - `src/prototypes/team-runtime-host/src/permission.rs`（档位读写/切档事务/逐成员授予）
  - `src/prototypes/team-runtime-host/src/chat_tools.rs`（工具授权闸门）
  - `src/prototypes/r5-sealed-api/src/web_reads.rs`（HTTP 读投影）
- 存储键 `conversation-permission`，值是**显式 JSON 字符串**（`"read-only"`、`"workspace-write"`、`"full-access"`）。
  未设置时使用缺省档 `workspace-write`，不再用"键存在即只读"推断。
- 任意档可切任意档；切档在同一 SQLite 事务内推进 `control:run-generation`、废止旧 `pending/claimed`
  派发、打断 `running/pause_requested/cancel_requested` 会话并清除等待，随后宿主刷新取消在途 worker。
- **未实现 approval policy**：没有审批 UI、没有审批状态机、没有审批通道。
- **exec 按档位分层**（P7 加固后）：`read-only` 无 exec；`workspace-write` 只认 4 条白名单；
  `full-access` 任意绝对路径命令、不查白名单，且**放开 shell 解释器**（`bash -c` 可用，
  对齐 Codex 的 `danger-full-access`）。解释器判定解析**完整 argv**，`env`/`sudo`/`xargs`
  等包装器递归展开，见 §1.1。

## 1. 三档语义（对齐 Codex sandbox）

| 档位 | 文件 | exec | profile 上限 | 网络 |
|---|---|---|---|---|
| `read-only` | 只读；不授予 `write`/`edit` | 不授予 | 仍受 `profile.tools` 限制 | 仍受 profile `network` 闸门约束 |
| `workspace-write` | 仅在工作区根内创建/覆盖/精确编辑；经固定根 fd 逐段 `openat` | 仅默认白名单，不得放宽 | 同上 | 同上 |
| `full-access`（别名 `danger-full-access`） | 档位本身不再额外收紧 | 任意**绝对路径**命令，不查白名单；**解释器放开**（`bash -c`、`env … bash -c` 可用） | 同上（能收窄不能放大） | 同上 |

- 档位只做**收紧**：`profile.tools` 是上限，成员设置 `agent-settings:<agent>.tools` 只能在档位授予集合内再收窄。
- `bash` 永远不授予，即使 profile 或成员设置里写了它。
- workspace-write 的写入边界：
  - 拒绝绝对路径、空段、`.`、`..`、NUL、超长路径；
  - 逐段 `openat(..., O_NOFOLLOW|O_DIRECTORY)`，父目录是符号链接即拒绝；
  - 叶子先 `fstatat` 核对普通文件且 `st_nlink == 1`，再打开、复核、最后截断，避免"拒绝但已清空"的副作用；
  - 写入后再核对工作区根 fd 仍锚定原设备/inode。
- exec 白名单：`/bin/pwd`、`/bin/echo`、`/usr/bin/true`、`/usr/bin/false`。
  `workspace-write` 只认默认白名单，环境变量不放宽它；`full-access` 不查白名单
  （`TEAMHARNESS_EXEC_ALLOWLIST` 仍保留为兼容，但不再影响 full-access 的准入）。
- **没有 OS 沙箱**：`full-access` 已放开解释器，不声称能约束任意命令的副作用；
  `workspace-write` 的 4 条白名单与 `read-only` 的无 exec 仍是硬边界。

### 1.1 解释器矩阵（P7 加固）

实现位置：`src/prototypes/permission-policy/src/lib.rs` 的 `resolve_exec` / `interpreter_denied` /
`is_interpreter` / `exec_allowed`（唯一实现，宿主 `chat_tools::exec_tool` 只调用）。

| argv 形态 | `read-only` | `workspace-write` | `full-access` | 错误码 |
|---|---|---|---|---|
| `bash -c …`、`sh -c …`、`zsh -c …` 等 shell | 拒 | 拒 | **放** | `tool_permission` |
| `python -c …`、`python3.12 -c …`、`node -e …`、`perl -e …`、`ruby -e …`、`php -r …`、`Rscript -e …` | 拒 | 拒 | **放** | `tool_permission` |
| `env /bin/bash -c …`、`env -i bash s.sh`、`env FOO=bar bash` | 拒 | 拒 | **放** | `tool_permission` |
| `env -S 'bash -c …'`（字符串再拆 argv，静态解析不了） | 拒 | 拒 | **放** | `tool_permission` |
| `sudo -u root bash -c …`、`sudo -uroot bash` | 拒 | 拒 | **放** | `tool_permission` |
| `nohup` / `time` / `nice` / `xargs` / `command` / `exec` / `setsid` / `stdbuf` / `timeout` / `doas` / `busybox` → 解释器 | 拒 | 拒 | **放** | `tool_permission` |
| `find … -exec bash -c … ;` | 拒 | 拒 | **放** | `tool_permission` |
| 非解释器命令 + `-c` / `--command` | 拒（无 exec） | 拒 | 拒 | `exec_denied` |
| 非解释器命令（正常参数） | 拒 | 仅白名单 | **放** | `tool_permission` / — |

判定规则：

1. 0 号命令按 basename 小写、去尾部版本号后命中解释器清单即算解释器
   （`sh/bash/zsh/dash/fish/ksh/csh/tcsh/pwsh/python/node/perl/ruby/php/lua/deno/bun/rscript/osascript/tclsh/expect`）。
2. 命中包装器（`env`、`sudo`、`nohup`、`time`、`nice`、`xargs`、`command`、`exec`、
   `setsid`、`stdbuf`、`timeout`、`doas`、`busybox`）时，按该包装器的选项表跳过选项与取值，
   取第一个位置参数作为下一层命令，递归（上限 8 层）；`env` 额外跳过 `NAME=VALUE`，
   `timeout` 的第一个位置参数是时长，`xargs` 无命令等价 `echo`，`command -v/-V` 只查询。
3. `find`/`gfind` 的 `-exec`/`-execdir`/`-ok`/`-okdir` 谓词也递归判定。
4. `read-only`/`workspace-write` 下解释器一律 `tool_permission`；`full-access` 跳过解释器闸门。
5. `-c`/`--command` 在**非解释器**命令上仍是 `exec_denied`（三档一致），写进 §1.1 即文档口径。

## 2. 合并前后的 grep 证据

合并前（初始读取到的三份平行实现）：

```text
src/prototypes/team-runtime-host/src/permission.rs:4
  pub const INVALID: &str = "当前仅支持 read-only；workspace 和 full-access 尚未验证";
src/prototypes/team-runtime-host/src/permission.rs:8
  patch.as_object().is_some_and(|fields| fields.len() == 1 && patch["mode"] == "read-only")
src/prototypes/team-runtime-host/src/chat_tools.rs:87
  if !permission.is_empty() && permission != "\"read-only\"" { return Err("tool_permission".into()); }
src/prototypes/r5-sealed-api/src/web_reads.rs:31
  let mode = if record(db, "conversation-permission")?.is_some() { "read-only" } else { "legacy" };
```

合并后（本仓库当前实测）：

```text
$ grep -rn "enum Mode" src/prototypes --include='*.rs'
src/prototypes/permission-policy/src/lib.rs:21:pub enum Mode {

$ grep -rn '"read-only"\|"workspace-write"\|"full-access"\|"danger-full-access"' src/prototypes --include='*.rs'
（命中全部在 src/prototypes/permission-policy/src/lib.rs，其余 Rust 文件 0 命中）

$ grep -rn "permissionTools\|CONVERSATION_PERMISSION_KEY" src/prototypes --include='*.mjs' --include='*.rs'
（0 命中）

$ grep -rn "teamharness_permission_policy\|permission::" src/prototypes/team-runtime-host/src src/prototypes/r5-sealed-api/src
team-runtime-host/src/permission.rs   → 档位读写/授予适配
team-runtime-host/src/chat_tools.rs   → authorize_tool → permission::grants
r5-sealed-api/src/web_reads.rs        → policy::Mode / modes_payload
```

原型 worker 侧不再解释档位：Rust 宿主按 `permission::grants` 算好工具清单，经
`TEAMHARNESS_GRANTED_TOOLS` 传给 `pi-worker.mjs`；`chat-tools.mjs` / `member-tool-projection.mjs`
只消费该清单并做注册表交集，不再调用 Node 的 `Runtime.prototype.permissionTools`。
模型可见的 `read`/`write`/`edit`/`exec` 定义也由这份授予清单决定，工具请求统一转到宿主执行，
因此"授予集"与"模型能看到的工具"同源。

## 3. 切档事务与可逆性

`permission::restrict` 的行为：

1. 校验 patch 必须恰好是 `{"mode": <三档之一或别名>}`，否则 `permission: ...`。
2. 目标档等于当前档 → 直接返回 `changed=false`，不推进代次（幂等）。
3. 否则同一 `BEGIN IMMEDIATE` 事务内：
   - `control:run-generation` +1；
   - `team_dispatch` 中旧代次 `pending/claimed` → `discarded`；
   - `session:*` 的 `running/pause_requested/cancel_requested` → `interrupted` 并追加错误；
   - 删除活跃成员等待、把 `waiting/running` 置 `idle`；
   - 写入显式档位值，核对 `changes()==1`。
4. 提交后宿主 `refresh()` 取消在途 worker（kill + wait），响应里带 `previous`、新 `mode`、`available_modes`。

因此旧 claim 的下一次工具请求会先撞 `claim_gate`（claim/代次不符）而返回 `tool_permission`，
在途 worker 进程在切档返回时已经退出。

## 4. `available_modes` 形状

三档**真枚举**，每档带是否可用、原因与实际工具集：

```json
{
  "mode": "read-only",
  "default_mode": "workspace-write",
  "approval_policy": "not_implemented",
  "exec": "whitelist",
  "available_modes": [
    {"mode": "read-only", "available": true,
     "reason": "文件只读；write/edit/exec 不授予", "tools": ["read", "team_task"]},
    {"mode": "workspace-write", "available": false,
     "reason": "profile/成员设置未授予该档可放开的工具，与 read-only 等价", "tools": ["read", "team_task"]},
    {"mode": "full-access", "available": false,
     "reason": "profile/成员设置未授予该档可放开的工具，与 read-only 等价", "tools": ["read", "team_task"]}
  ],
  "granted_tools": ["read", "team_task"],
  "denied_tools": [{"tool": "write", "code": "profile_ceiling", "reason": "profile 未授予 write"}],
  "agents": [{"agent": "A", "profile_tools": ["read", "team_task"],
              "tools": ["read", "team_task"], "denied_tools": []}]
}
```

- `available=true` 的含义：该档能在当前 profile/成员上限内**真的多授予**至少一个工具。
- profile 未授 `write`/`edit`/`exec` 时，`workspace-write`/`full-access` 仍可被选中，但会明确报
  `available=false` 与原因，且不会授出写/exec 工具。
- 宿主控制面 `permission_state` 与 `restrict_permission` 的响应、r5 `GET /permission` 用的是同一个
  `policy::modes_payload`。

## 5. 验收（实测，2026-12-10）

命令与结果：

```sh
$ ~/.cargo/bin/cargo test --offline --manifest-path src/prototypes/permission-policy/Cargo.toml
test result: ok. 7 passed; 0 failed

$ ~/.cargo/bin/cargo test --offline --manifest-path src/prototypes/team-runtime-host/Cargo.toml
test result: ok. 14 passed; 0 failed
（含 workspace_write 单测：根内写入、`..`/绝对路径/符号链接/符号链接目录/多硬链接拒绝、超长拒绝）

$ ~/.cargo/bin/cargo build --offline --locked --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
Finished `dev` profile

$ node tests/p3-permission-tiers.mjs
P3 permissions PASS: 3 tiers, round trip, revoked claim/worker, zero-side-effect read-only,
workspace escapes, true available_modes, single source
```

P7 加固后（2026-12-10 复跑，`CARGO_TARGET_DIR=$PWD/tmp/p7h-target`）：

```text
permission-policy cargo test  → 10 passed（新增 interpreter_resolution_unwraps_the_full_argv、
                                wrapper_samples_are_denied_outside_full_access）
team-runtime-host cargo test  → 24 passed
node tests/p3-permission-tiers.mjs → PASS（含解释器矩阵 / 包装器绕行 / 控制面拒绝审计 / stored_mode）
node tests/r5-rust-permission.mjs  → PASS（含 stored_mode / mode_clamped 回落断言）
node tests/p7-write-tools-and-self-review.mjs → PASS（full-access bash -c=hi、env→bash -c=env-hi）
```

`tests/p3-permission-tiers.mjs` 的断言对应验收项：

| 验收 | 实测做法 |
|---|---|
| ① 三档 × 实际授予工具集 | 逐档 `permission_state` 断言 `agents[0].tools` 精确集合；`read`/`write`/`edit`/`exec` 逐工具实调宿主闸门 |
| ② 往返对称 | `read-only → workspace-write → full-access → read-only`；比较两次 `read-only` 的 `available_modes` 与 `agents` 全等 |
| ③ 旧 claim/在途被拒 | 切档后旧 dispatch 的工具调用返回 `tool_permission`；`interrupted.cancelled` 含旧 dispatch，旧 worker pid `kill(0)` 报 `ESRCH` |
| ④ read-only 零副作用 | 被拒写后：SQLite 行数/`mtimeNs`/`size` 不变，目标文件不存在，既有 `notes.txt` 内容与 mtime 不变 |
| ⑤ workspace-write 越界 | `../`、绝对路径、`sub/../../`、符号链接文件、符号链接目录、工作区外硬链接全部拒绝，外部文件内容不变；根内写入成功 |
| ⑥ 真枚举与受限档 | 受限 fixture（profile 仅 `read`、`team_task`）+ `full-access`：三档齐全，受限两档 `available=false` 且有原因，写工具不授予 |
| ⑦ 档位定义唯一 | 脚本内遍历 `src/prototypes/**/*.rs`：`enum Mode` 仅 1 处；三档字面量在 permission-policy 之外 0 处；三处引用均命中 |

其他证据：

- Node 冻结目录内容摘要：`src/application`、`src/infrastructure`、`src/domain`、`src/interfaces` 与
  `configs/teamharness.json` 共 163 个文件，验收前后 sha256/mtime/size 全等（基线见 `tmp/p3/frozen-baseline.json`）。
- 未起停 `8765`，未写 `backend/data/`，未写 `.blackboard/board.db`，未联网，未读取凭据，未执行 git。
- 构建与夹具全部落在 `tmp/` 隔离目录；测试结束删除。

## 6. 已知差异与未验证部分

- **未实现 approval policy**（重复声明）：没有审批通道、没有审批状态机、没有审批 UI；
  exec 按档位分层（`full-access` 任意命令 + 解释器，`workspace-write` 4 条白名单，`read-only` 无 exec）。
- `tests/r5-rust-permission.mjs` 已按 P3 新契约重写为 Rust 自足验收（只把 Node 当夹具构造），
  P7 加固后复跑通过；`tests/rust-member-tool-projection.test.mjs` 仍用 `conversationPermission`
  旧入参、抛 `TypeError`，未改，不能拿来评价新功能。
- r5 `GET /permission` 与 `PATCH /permission`：`GET` 已在 `tests/p7-write-tools-and-self-review.mjs`
  里走真实 HTTP（默认会话），`PATCH` 仍只经宿主 control op 验收，未单独起 HTTP PATCH。
- 前端（`src/interfaces/**`，冻结）仍按旧契约解析：`harness-api.ts` 用 `stringList(available_modes)` 校验字符串数组，
  `session-permission.tsx` 只区分 `legacy` 与"只读"。本候选把 `available_modes` 换成对象数组（每档带
  `available`/`reason`/`tools`）后，切流前必须同步更新前端解析与档位文案；本次按口径 B 未改前端。
- 真实模型是否按工具清单正确选择 `write`/`exec` 未验证；worker 工具清单传递只做了代码路径核对。
- 网络仍由 profile `network` 闸门控制，本次未改，也未做联网验收。
- `edit` 的"读取→唯一匹配→写回"不是跨进程原子操作；并发外部改动依赖根 fd 与授权前后复核，不允许声称强一致。
- `permission.rs` 的 SQL 里直接写了 `conversation-permission` 键字面量；crate 里的 `STORAGE_KEY` 是同一事实的
  常量声明，若改键名需同步这两处（枚举/过滤规则没有第二份）。
- 前端未改（本任务不涉及布局/按钮）。

## 7. 改动文件

新增：

- `src/prototypes/permission-policy/{Cargo.toml,README.md,src/lib.rs}`
- `src/prototypes/team-runtime-host/src/workspace_write.rs`
- `tests/p3-permission-tiers.mjs`
- `docs/harness-permissions.md`

修改（仅 `src/prototypes/**`）：

- `team-runtime-host`: `Cargo.toml`、`Cargo.lock`、`src/permission.rs`、`src/chat_tools.rs`、`src/main.rs`、
  `src/control.rs`、`src/workspace_read.rs`、`chat-tools.mjs`、`member-tool-projection.mjs`、
  `pi-worker.mjs`、`context.mjs`
- `r5-sealed-api`: `Cargo.toml`、`Cargo.lock`、`src/web_reads.rs`、`src/operations.rs`、`src/runtime.rs`

P7 加固（2026-12-10）追加修改：

- `permission-policy/src/lib.rs`：解释器清单 `INTERPRETERS`、`resolve_exec` / `interpreter_denied` /
  `is_interpreter`、`exec_allowed` 按档位放开/拒绝，新增 3 个单测
- `team-runtime-host/src/control.rs`：`restrict_permission` 拒绝写 `audit_event`（`tool=permission`）
- `team-runtime-host/src/permission.rs` + `r5-sealed-api/src/web_reads.rs`：`stored_mode` / `mode_clamped` 恒存在
- 测试：`tests/p3-permission-tiers.mjs`、`tests/r5-rust-permission.mjs`、`tests/p7-write-tools-and-self-review.mjs`
- 文档：本文件 §0/§1/§1.1/§5/§6/§7 与 `docs/write-tools-and-self-review.md` §0/§1/§7/§8/§9
