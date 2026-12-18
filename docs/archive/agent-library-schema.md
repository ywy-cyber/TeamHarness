# 历史：Agent 库记录 schema（P4）

Agent 库仍是 append-only：`records` 表里 `agent-library:<id>:<version>` 存一条 JSON，`agent-library-counter:<id>` 存该 id 已提交的最大版本。新格式的写入、读取、版本决策与凭据校验只实现一份，落在 Rust 候选 crate `src/prototypes/agent-library-schema`（`teamharness-agent-library`）；`team-runtime-host` 与 `r5-sealed-api` 都依赖它，Node 应用目录未改动。

## 新格式

```json
{
  "id": "coder",
  "version": 10,
  "personal_prompt": "只改指定的文件，先读再写。",
  "model": {
    "provider_id": "fixture",
    "base_url": "https://example.invalid/v1",
    "api": "openai-chat-completions",
    "credential_ref": "env:TEAMHARNESS_KEY",
    "network": false,
    "name": "fixture-model"
  },
  "profile": "fixture",
  "tools": ["view", "edit"],
  "created_at": 1760000000000
}
```

- `personal_prompt`：必填字符串，允许空串，按 UTF-16 码元计不超过 10000。
- `model`：必填对象，键被显式白名单限定为 `provider_id` / `base_url` / `api` / `credential_ref` / `network`，可选 `name`（模型名，沿用 profile 的 `model` 字段语义）；未知键按名字拒绝。`api` 是供应商协议的快照，支持 `openai-responses` 与 `openai-chat-completions`，不是模型侧覆盖项；`base_url` 必须是无凭据、无查询参数、无片段的 HTTPS URL。
- `profile`：可选，写入时缺省取配置 `active` profile；它仍是成员工具策略的基座 lineage。
- `tools`：可选，无重复的非空字符串数组。
- `created_at`：服务端时钟（毫秒），不接收客户端传入。
- `version`（写请求可选）：显式版本仅用于幂等重放；不传时由计数器生成下一版。

## 旧格式兼容

历史记录 `{id, version, profile, prompt}` 原样可读：

- `GET /api/v2/agent-library` 仍返回原始记录（旧前端/旧读侧不变），只修正排序。
- `GET /api/v2/agent-library?schema=canonical` 走 `schema::project`：`prompt` 投影为 `personal_prompt`，`model` 从配置 `profiles[profile]` 解析成新格式的模型对象；`created_at` 为 `null`（历史记录没有该字段，不臆造）。
- 旧三字段写入 `{id, profile, prompt}` 继续接受并原样落盘，既有调用方与 G75 回归不变；混入 `version` 或其他字段的旧形状会被拒。
- 运行时消费端（`provider-settings.mjs`、`run-preflight.mjs`、`pi-worker.mjs`）先看记录的 `model` / `personal_prompt`，没有才回退 `profiles[profile]` / `prompt`。

## 版本与重放

- 排序：`schema::sort_records` 按 `(id, 数值 version)` 排序，不再依赖 SQLite 的 `ORDER BY key`（字典序会把 v10 排到 v9 前面）。
- 未传 `version`：只能新建 `counter + 1`。
- 显式 `version` 且记录已存在：内容（除 `created_at` 外）逐字段相同则幂等返回原记录；不同则报 `agent_library` 冲突，不覆盖。
- 显式 `version` 且记录不存在：必须等于 `counter + 1`，跳号或回填被拒。
- 记录与计数器在同一 `BEGIN IMMEDIATE` 事务内写入；计数器写失败整体回滚。

## 字段白名单与凭据

- `schema::parse_draft`：显式允许 `id` / `version` / `personal_prompt` / `model` / `profile` / `tools`；旧三字段单独识别；其余键返回 `未知字段: <key>`。
- `schema::parse_model`：模型对象的显式白名单，返回 `model 未知字段: <key>`。
- **凭据拒绝发生在 `schema::validate_credential_ref`**（`src/prototypes/agent-library-schema/src/lib.rs`）：只接受 `env:[A-Z_][A-Z0-9_]*`，或 `auth_tokens:baizhi_api_key` 配合 `provider_id=baizhi` 与百智云官方端点；其余（含明文、任意 `auth_tokens:`）返回错误码 `credential`。宿主在写库前调用，记录里不会出现明文；落盘前还对整条 JSON 做 Bearer/`sk-` 脱敏。

## 入口

| 方法 | 路径 | 行为 |
|---|---|---|
| `POST` | `/api/v2/agent-library` | 追加新版本；新格式或旧三字段 |
| `GET` | `/api/v2/agent-library` | 原始记录（旧形状保留），数值版本排序 |
| `GET` | `/api/v2/agent-library?schema=canonical` | 投影成新格式，旧记录也含 `personal_prompt` + `model` |

错误码：`agent_library`（校验/版本冲突）、`credential`（凭据不是引用）。

## 验收

```sh
CARGO_TARGET_DIR="$PWD/tmp/p4-r5-target" ~/.cargo/bin/cargo build --offline \
  --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
CARGO_TARGET_DIR="$PWD/tmp/p4-host-target" ~/.cargo/bin/cargo build --offline \
  --manifest-path src/prototypes/team-runtime-host/Cargo.toml
node tests/r5-agent-library-schema.mjs \
  "$PWD/tmp/p4-r5-target/debug/teamharness-r5-sealed-api" \
  "$PWD/tmp/p4-host-target/debug/teamharness-team-runtime-host"
CARGO_TARGET_DIR="$PWD/tmp/p4-schema-target" ~/.cargo/bin/cargo test --offline \
  --manifest-path src/prototypes/agent-library-schema/Cargo.toml
node --test tests/agent-library-consumption.test.mjs
```

`tests/r5-agent-library-schema.mjs` 只用 Rust 二进制和原始 SQLite 夹具，不导入现役 Node 应用，也不拿它当 oracle。

## 预设收敛为样例

**Agent 名单以 Agent 库为准**；`config.agent_presets` 只保留一条新建会话的兜底样例，不再承载成员名单。

- 改动文件：
  - `src/prototypes/team-runtime-host/provider-settings.mjs`
  - `src/prototypes/team-runtime-host/run-preflight.mjs`（同一兜底，避免派发预检先卡住）
  - 当时的切流候选配置（已退役；当前示例见 `configs/teamharness.example.json`）。
  - `/Users/ychyang/Documents/TeamHarness/tmp/r6-release/teamharness.r6.json`（现役 8765 的启动配置）
  - `src/interfaces/web/components/harness/agent-library.tsx`（「现有 Agents」只列库内版本）
  - 正式冻结配置 `configs/teamharness.json` **未动**。
- 样例预设：`agent_presets` 只剩 `{"sample": "baizhi-deepseek-flash"}`，并附 `agent_presets_note`
  说明「仅作旧夹具/兼容用」。成员来源已收敛为 Agent 库：新建会话与 `/add_agent` 只接受 `agent-library:<id>:*` 里存在的 id，config 预设不再放行。
- 对账规则：saved 会话的成员在 Agent 库里查不到时，从会话移除并写一条 `system` 流（Node 与 Rust 同口径）。旧实现回退 `activeProfile`（若该
  profile 存在），否则回退 config 的 `active`；回退后仍按该 profile 的 `network` 校验。只有连
  active/activeProfile 都不存在时才报 `provider_config: 成员未配置模型`。`candidateProvider`
  （provider-settings.mjs）与派发预检（run-preflight.mjs）同口径；后者用本库的
  `active-profile` 记录，没有则用 config 的 `active`。这条兼容是为「预设收敛为样例」准备的。
- 既有会话为什么仍能跑：`default` 的 A/B/C 与保存会话的 `DeepSeek-A`/`DeepSeek-B` 都不依赖
  config 预设查表——saved 查不到即回退 active（`baizhi-deepseek-flash`，network 开启），
  default 走 `active-profile`/active。因此删预设不会把已有成员卡在 `provider_config`。
- 前端：`agent-library.tsx` 的「现有 Agents」只按库内版本聚合 id，不再合并配置预设；库为空时显示
  「还没有 Agent。点「+ 新建 Agent」创建第一个；config 里保留了一条样例预设 `sample` 供新建会话兜底」。
  版本历史、personal prompt、成员设置的「Agent 版本」绑定均保留。
