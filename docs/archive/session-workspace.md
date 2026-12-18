# 历史：会话工作区绑定（P9）

会话建立时绑定一个工作区；工作区内有受管的 `.teamharness/` 结构。版本属于 harness 层 /
Agent 库，会话层不再管理 Agent 版本绑定。

## 一、结论先行

| 问题 | 定论 |
|---|---|
| 工作区存在哪 | 会话配置 `conversation-config:<session>` 的 `workspace` 字段（绝对规范路径） |
| 创建时可指定吗 | 可以：`POST /api/v2/conversations` 的 `workspace`；缺省 = 当前工程根（运维配置里唯一的 `profile.workspace`） |
| 工作区结构谁建 | 会话首次绑定工作区时（新会话启动宿主）由宿主建：`.teamharness/`、`config.toml`、`workspace-prompts/` |
| `config.toml` 会覆盖吗 | 不会。`O_CREAT\|O_EXCL` 创建；已存在一律保留（并发下也按“已存在”处理） |
| 成员提示词谁建 | `/add_agent` 成功后立刻建空文件；会话启动时也会为 config 里尚未声明的成员补齐 |
| 运行时用哪个根 | 该会话宿主进程自己的根：配置 `workspace` 优先；未绑定的旧会话回退 `--approve-write-root` 传入的全局根 |
| 会话层还看 `agent-role` 吗 | 不看。旧记录保留作历史；`/agents/:agent/role` 端点保留 200 兼容但已弃用 |

## 二、目录结构与 `config.toml`

```
<workspace>/
├── .teamharness/
│   ├── config.toml                 # 最小工作区配置，首次绑定写入，之后不覆盖
│   └── workspace-prompts/
│       ├── A.md                    # 每个成员一个 0 字节空文件（首次加入时创建）
│       └── B.md
└── ...                             # 工作区原有内容
```

`config.toml` 内容样例（`path` 为工作区绝对路径，按 TOML basic string 转义 `\` 与 `"`）：

```toml
[workspace]
path = "/Users/example/project"
```

`workspace-prompts/<agent>.md` 是**受管目录**：新会话的 `workspace_prompt[agent]` 一律记为
相对路径 `.teamharness/workspace-prompts/<agent>.md`。旧会话里遗留的单段 basename
（例如 `SCOPE.md`）仍然被接受和读取，不会被自动迁移。

## 三、创建时机与覆盖规则

1. **新会话创建**：`POST /api/v2/conversations` 校验 `workspace` 后，把
   `{agents, workspace_prompt:{}, workspace}` 写进新会话库（键
   `conversation-config:<id>`）。该会话宿主启动时从这条记录取路径，重做安全校验、打开根，
   然后：
   - 确保 `.teamharness/` 与 `.teamharness/workspace-prompts/` 存在；
   - 仅在 `config.toml` 不存在时写入最小内容；
   - 为 config 的每位成员补齐空提示词并写回相对路径。
2. **同一工作区被第二个会话绑定时**：目录已存在就复用；`config.toml` 已存在**绝不覆盖**；
   只会给新成员补新的空提示词文件。
3. **`/add_agent @X` 成功后**：若 `<ws>/.teamharness/workspace-prompts/X.md` 不存在，
   创建 0 字节文件，并把 `workspace_prompt["X"]` 记为相对路径；文件已存在则原样保留，
   **不截断、不清空**。成员被移除时只删配置里的声明，文件保留（重加回来仍是原内容）。
4. **旧会话（配置里没有 `workspace`）**：不碰文件系统，运行时继续用
   `--approve-write-root` 传入的全局 workspace 根（兼容旧行为）。

## 四、HTTP 面

### `POST /api/v2/conversations`

请求体字段：`title`、`agents`、`workspace`（可选）。其它字段（包括任何版本信息）一律
`400 {"error":"conversation"}`。

`workspace` 校验（全部通过才写库；失败返回 `400 {"error":"workspace","message":...}`）：

- 必须是绝对路径字符串；
- 已存在、是目录；
- 必须是**规范路径**：`canonicalize()` 结果与输入逐字节一致，因此任何一段符号链接、
  含 `..` 的路径、尾随 `/` 都会被拒；
- 目录可写（先看 mode 位，再真实创建并删除一个探针文件，覆盖 ACL / 只读挂载）。

缺省时不传 `workspace`：用当前工程根（`serve-operations --pi-node` 启动时配置里
`profile.workspace` 解析出的唯一根）；无 Pi 的夹具模式没有该概念，则保持不绑定。

写库后、宿主启动前工作区若被删除或改权限，宿主启动会显式失败（POST 表现为
`runtime_outcome_unknown`），不会静默换到别的根。

### `GET /api/v2/conversations/:id/config`

读投影新增 `workspace`（未绑定为 `null`），其余字段不变：

```json
{
  "session": "uuid",
  "source": "explicit",
  "workspace": "/Users/example/project",
  "agents": ["A"],
  "workspace_prompt": {"A": ".teamharness/workspace-prompts/A.md"},
  "workspace_prompt_text": {"A": ""},
  "workspace_prompt_errors": {},
  "files": [{"agent": "A", "filename": ".teamharness/workspace-prompts/A.md", "available": true, "chars": 0}]
}
```

`PATCH …/config` 与 `POST …/config/migrate` 不改 `workspace`；补丁里带 `workspace` 会被
`400 config` 拒绝（工作区只能在创建会话时绑定）。

## 五、运行时根解析

每个会话由独立宿主进程运行（默认会话一个库、保存会话各自一个库），因此“会话工作区”
落在进程边界上：

1. 宿主启动时读 `conversation-config:<session>`；
2. `workspace` 存在 → `WorkspaceRoot::open_path`：非符号链接、目录、`canonicalize()`
   与输入一致，再从打开的 fd 取 `dev:ino` 固定根；失败则宿主启动失败（不静默回退到别的根）；
3. 打开成功后执行第三节的结构初始化，`read` / `write` / `edit` / `exec` 的相对根、
   workspace 提示词读取、提示词版本化写入都以这个根为准；
4. `workspace` 不存在（旧会话）→ 继续用启动参数里 `--workspace-root` 传入的全局根；
   两者都没有时文件工具返回 `tool_permission`（夹具模式既有行为）。

边界说明：

- 支持的是**每会话一个根**，不是“同一会话多根 / 每 Agent 一个根”；同会话所有 Agent
  共享该会话的根。
- `full-access` 档仍按既有语义允许写根外（这是档位能力，不是工作区绑定引入的）。

## 六、安全边界

- **只认已登记路径**：宿主只从 `conversation-config` 的 `workspace` 取根；HTTP 不提供
  任何“按请求传路径”的读写接口。`--approve-write-root` 的全局根只作为未绑定旧会话的
  回退，不因工作区绑定而扩大。
- **打开根时重做校验**：`workspace` 写入前由 API 校验一次（早拒绝），宿主打开时再按同一
  口径校验一次（不信任调用方传入的 identity，自己从 fd 取 `dev:ino`）。
- **结构初始化不跟随符号链接**：`.teamharness`、`workspace-prompts` 都用
  `mkdirat` + `openat(O_DIRECTORY|O_NOFOLLOW)`；`config.toml` 与提示词文件用
  `O_CREAT|O_EXCL|O_NOFOLLOW`，不截断已有文件，符号链接/硬链接/非普通文件直接拒绝。
- **提示词路径受管**：配置里的 `workspace_prompt` 只接受单段 basename（兼容旧配置）或
  `.teamharness/workspace-prompts/` 下的相对路径；绝对路径、`..`、反斜杠、控制字符拒绝。

## 七、与旧字段 / 旧端点的兼容关系

| 旧东西 | 现在 |
|---|---|
| `workspace_prompt[agent] = "SCOPE.md"`（单段 basename） | 继续接受、继续从会话根读取；新会话不再这样写 |
| 会话 config 没有 `workspace` | 合法：旧会话，运行时回退全局根；不会自动写 `.teamharness` |
| `agent-role:<agent>` 记录 | **保留不删、不再读取**：不参与成员判定、模型解析、个人/工作区提示词解析 |
| 成员模型 / 个人提示词来源 | Agent 库里该 id 的**最新版本**（按数值版本号取最大）；取不到则按预设/活动 profile 基座 |
| `PATCH/GET /api/v2/conversations/:id/agents/:agent/role` | 已弃用但保留 200 兼容（旧客户端仍可读写历史记录）；新代码不要依赖，绑定值不参与任何解析 |
| 保存会话的会话级配置 | 需要 `serve-operations` 带 `--pi-node`（与现役 8765 一致）；无 Pi 的运维模式沿用旧限制，保存会话没有会话级配置路径 |

## 八、验收

```bash
CARGO_TARGET_DIR=$PWD/tmp/sw-target cargo build --offline --locked \
  --manifest-path src/prototypes/r5-sealed-api/Cargo.toml

# 单元测试（结构初始化 / 路径校验 / 配置结构）
CARGO_TARGET_DIR=$PWD/tmp/sw-target cargo test --offline --locked \
  --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
CARGO_TARGET_DIR=$PWD/tmp/sw-target cargo test --offline --locked \
  --manifest-path src/prototypes/team-runtime-host/Cargo.toml

# 端到端（自足：Rust 候选 + 本地 HTTPS 假 provider；工作区都在 tmp 下）
SW_BUILD=$PWD/tmp/sw-target node --test tests/session-workspace.test.mjs
```

`tests/session-workspace.test.mjs` 覆盖：结构三件套与二次初始化不覆盖、非法 workspace 的
`workspace` 错误码、`/add_agent` 空文件与不覆盖、派发 `read` 根 = 会话 workspace、
旧会话回退全局根、`agent-role` 指向 v1 但实际使用库内最新 v2 的模型与个人提示词。
