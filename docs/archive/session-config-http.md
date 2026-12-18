# 历史：会话 config / 成员设置 / Agent 库的 HTTP 面（P6）

P6 落地说明。口径 B：只写 Rust 候选（`src/prototypes/r5-sealed-api/**` 与
`team-runtime-host` 的必要接线）；现役 Node 应用与 `configs/teamharness.json` 未动；
`r5-sealed-api/src/http.rs`（410 退役表）未动。验收不拿 Node 实现当 oracle。

## 一、端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v2/conversations/:id/config` | 会话配置读投影（`:id` 为 `default` 或保存会话 uuid） |
| PATCH | 同上 | 只改 `workspace_prompt`；成员增删必须走 `/add_agent`、`/remove_agent` |
| POST | `/api/v2/conversations/:id/config/migrate` | 把 fallback 固化成显式 config，回执带 `changed` |

三条路由落在 `src/prototypes/r5-sealed-api/src/runtime.rs` 的 `serve_bound` 分发闭包里；
读投影/整形在 `web_reads.rs`；结构校验与写库仍是 `team-runtime-host/src/session_config.rs`
的同一份 `validate`，HTTP 层不写第二份校验。宿主 control 协议新增
`patch_conversation_config`（载荷 `{patch:{...}}`），与既有
`conversation_config` / `set_conversation_config` / `migrate_conversation_config` 共用实现。

## 二、GET config

```json
{
  "session": "default",
  "source": "explicit",
  "agents": ["A"],
  "roster": ["A"],
  "consistent": true,
  "workspace_prompt": {"A": "SCOPE.md"},
  "workspace_prompt_text": {"A": "文件当前文本"},
  "workspace_prompt_errors": {},
  "files": [{"agent": "A", "filename": "SCOPE.md", "available": true, "chars": 13}]
}
```

- `consistent` = 显式配置的 `agents` 与 `ledger_roster` 当前有效成员是否完全一致；旧会话
  没有显式配置时为 `true`（`source:"fallback"`，成员就是 roster）。
- `workspace_prompt_text` 只放**确实读到**的当前生效文本；读不到时该成员**不出现**在这里，
  由 `workspace_prompt_errors[agent] = {error, message}` 给显式错误码（`instructions` /
  `context_limit`），绝不以空串冒充。`files[].reason` 仍保留同一原因码。
- fallback 会话的 `workspace_prompt` 为空对象（没有显式文件声明），但
  `workspace_prompt_text` 给出按冻结候选读到的实际文本。

## 三、PATCH config

- 允许字段：`workspace_prompt`（必填，对象：成员 → 单段 basename）；`agents` 可原样回显，
  但必须与当前生效成员**完全相同**，否则显式拒绝。
- 任何其它字段、越界文件名（`/`、`\`、`..`、`.`、`~` 开头、NUL/控制字符、超长）、
  指向非成员的文件声明、`agents` 不一致，一律 `400 {"error":"config","message":...}`，
  且**不产生任何写副作用**（拒绝发生在 `reconcile`/`write` 之前）。
- 合法写入返回完整读投影 + `changed`；同内容重复写入 `changed:false`（幂等）。
- 旧会话（无显式 config）上 PATCH 会把 `agents` 取当前 roster、`workspace_prompt` 取补丁
  内容，固化成显式配置（相当于 migrate + 改文件名）；成员表本身不变。

## 四、成员设置 `GET …/agents/:agent/settings`

在原投影（`tools`、`available_tools`、`core_tools`、`defaults`、`unsupported_tools`、
`restricted_tools`）之外，新增：

| 字段 | 含义 |
|---|---|
| `writable` | 现在能否通过 `PATCH …/settings` 修改该成员设置 |
| `writable_reason` | 不可写时的稳定原因码（可写为 `null`） |
| `writable_message` | 原因的人读文案 |
| `availability` | `configured`（有可用 profile）/ `offline` |
| `active_tools` | 当前档位 + 成员收窄后**真正生效**的工具（与 `tools` 相同，显式给出） |
| `granted_tools` | 当前档位授予上限（profile ∩ 档位，未计成员收窄） |
| `permission_mode` | 当前档位名 |

`writable` 的判定（`web_reads::settings_capability`，与 PATCH 准入同源）：

1. 成员在会话 config 的成员表内（fallback 取 roster）→ 否则 `not_in_config`；
2. 服务可写（宿主进程存活且会话库通过写者校验）→ 否则 `read_only_service`；
3. `availability == "configured"` → 否则 `offline`；
4. 档位不是 `read-only` → 否则 `permission_read_only`。

不可写时 `PATCH …/settings` 返回 `400 {"error":"permission"}`，不再出现“读侧说只读、写侧却
能改”的两套说法。`availability: "offline"` 只表示没有可用 profile（无 Pi 执行器或凭据缺失），
不伪造 `configured`。

## 五、Agent 库

`GET /api/v2/agent-library?schema=canonical` 的每条版本由
`teamharness-agent-library::project` 投影，必定包含 `personal_prompt` 与 `model`
（旧 `{profile,prompt}` 记录由 `profiles` 补 `model`）；`model` 按规范字段输出，
不再是裸 `profile` 名。

## 六、与 410 退役映射共存

新路由形状是 `/api/v2/conversations/:id/config[/migrate]`，不在 `http.rs::retired` 的
52 条登记表内；退役判定仍先于请求体解析，未知路径仍 404。实测同一服务上：

- `GET /api/tasks`、`/api/sessions`、`/api/v2/conversations/default/messages` → `410`，
  正文 `error:"retired"` 且 `replacement` 固定；
- `GET /api/v2/conversations/default/config` → `200`。

## 七、验证

```sh
$ CARGO_TARGET_DIR=$PWD/tmp/p6-target ~/.cargo/bin/cargo test --offline --locked \
    --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
test result: ok. 6 passed; 0 failed
$ CARGO_TARGET_DIR=$PWD/tmp/p6-target ~/.cargo/bin/cargo test --offline --locked \
    --manifest-path src/prototypes/team-runtime-host/Cargo.toml
test result: ok. 16 passed; 0 failed
$ P6_BUILD=$PWD/tmp/p6-target node --test tests/p6-session-config-http.test.mjs
✔ P6 config/settings/agent-library endpoints and 410 coexistence
```

`tests/p6-session-config-http.test.mjs` 用 `127.0.0.1:0` 自起自停 `serve-operations`，断言点
是真实 HTTP 响应与库快照（行数、字节数、config 记录、mtime），不导入现役 Node 应用。
回归：`tests/p5-session-config.test.mjs`、`tests/rust-pi-member-tools-patch.test.mjs`、
`tests/rust-serve-operations-workspace-read.test.mjs` 全绿。

## 八、边界

- 改：`src/prototypes/team-runtime-host/src/session_config.rs`（`patch`/文本投影/`commit`）、
  `src/prototypes/team-runtime-host/src/control.rs`（新 control op 登记）、
  `src/prototypes/r5-sealed-api/src/runtime.rs`、`web_reads.rs`、`operations.rs`。
- 未改：`r5-sealed-api/src/http.rs`、`src/application/**`、`src/infrastructure/**`、
  `src/domain/**`、`src/interfaces/**`、`configs/teamharness.json`。
- 新增：`tests/p6-session-config-http.test.mjs`、本文。
