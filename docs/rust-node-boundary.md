# Rust 迁移边界与删除前确认清单

状态：**删除标准已由主人确认；2026-12-15 正式 8765 已切到 Rust；前两批 Node 重复/无引用业务文件已删除并复测，其余删除待逐批确认**。本文列边界与剩余差异。

## 一、当前仍必须保留的运行时边界

### 1. Pi worker（Node 必需）

Pi 1.7.0 是 Node 包；Rust 宿主通过 `node pi-worker.mjs` 驱动模型。当前运行链需要的文件：

- `src/prototypes/team-runtime-host/pi-worker.mjs`
- `src/prototypes/team-runtime-host/context.mjs`
- `src/prototypes/team-runtime-host/provider-settings.mjs`
- `src/prototypes/team-runtime-host/chat-tools.mjs`
- `src/prototypes/team-runtime-host/provider-response-observer.mjs`
- `src/prototypes/team-runtime-host/prompt-prefixes.mjs`
- `src/prototypes/team-runtime-host/harness-system-prompt.mjs`
- `src/prototypes/team-runtime-host/run-preflight.mjs`
- `src/prototypes/team-runtime-host/context-worker.mjs`
- `src/prototypes/team-runtime-tool-gate/index.mjs`

Pi 依赖目录由 `PI_MODULES_ROOT` 指定，本机为 `var/pi/node_modules/@earendil-works`，要求 `@earendil-works/pi-coding-agent@1.7.0`（含匹配的 `pi-agent-core` / `pi-ai`）。

**当前尚未拆开的 Node 业务依赖**：worker 的精确静态 import 闭包为 43 个文件，完整保留清单、server-only 候选删除清单和未引用文件分类见 [node-deletion-candidates.md](node-deletion-candidates.md)。2026-12-15 已移除 `run-preflight.mjs` 对 `tests/accept.mjs` 的依赖（夹具配置内联），worker 闭包不再包含 Node HTTP server 与 tests；此前闭包为 67 个文件，现为 43 个。

这些依赖要么抽成最小 worker 侧运行时（不承担会话/团队业务），要么由 Rust 宿主通过协议提供。完成这一步前，不能删除 worker 依赖的 Node 模块；第一批 Node 服务端重复文件已删除，其余候选见上述清单，待主人确认。

### 2. Rust serving 内的 Node 子进程

- 原先 `r5-sealed-api/src/operations.rs::check_config` 启动 Node 校验配置，现已迁移为 `config_validate.rs` 的纯 Rust 校验，不再启动 Node 配置子进程；
- Node 仍由第 1 项的 Pi worker 需要；删除 Node 仍须完成 worker 依赖解耦。

### 3. 前端构建工具链（只需构建，不在 Rust 运行时）

- 源码/依赖：`src/interfaces/web`、`package.json`、Node 包管理器；
- 产物：`src/interfaces/web/out` 静态文件，由 Rust serving 直接托管；
- 运行时 `8765` 不需要 Node 来渲染页面；但重新构建前端仍需要 Node。删除 Node 工具链前需主人确认是否保留构建环境，或提供不依赖 Node 的构建方式。

### 4. 非运行时的测试/验收脚本

`tests/**/*.mjs`、`scripts/*.mjs` 中仍有 Node 测试脚本。它们不是生产运行路径，但删除 Node 前需决定保留哪一部分作为回归/对照工具。

## 二、Rust serving 已覆盖的功能（隔离/单元验证过的范围）

- 会话：创建（含 `permission_mode`，缺省只读）、改名、删除/归档、列表、单条读取、默认会话保护；
- 权限：三档模式、`valid` 字段、状态接口权限投影、无效权限拒绝 chat/run、full-access 操作员闸门；
- 工具：必需/可选工具目录、Agent 默认全部可选工具、成员工具覆盖、纯 Rust 成员工具投影、调用时权限拒绝；
- 成员设置：tools、personal_prompt、reasoning_effort、agents_md、revision/conflict，并接入受控 Pi worker；
- Harness：`GET/PATCH /api/v2/harness`，系统提示词与供应商配置、独立凭据文件、乐观并发 revision、原子替换；
- 模型链路：隔离副本上已用真实 DeepSeek 模型跑通用户聊天、工具调用与最终回复；
- 成员聊天记录：`GET /api/v2/conversations/:id/agents/:agent/transcript`（共享流最近 200 条可见消息 + 最近一轮运行过程 + 游标），隔离实测返回 200（默认会话 A：76 条会话记录、20 条 last_run）；
- 并发上限：`conversation-concurrency`（缺省 3、范围 1–8）、权限接口读取/修改、状态投影与宿主 `recover` 按上限排队；隔离实测 GET/PATCH/state 与非法值拒绝；多成员真实运行队列已做 concurrency=1（A/B/C 全部回复、needs_check=0）；
- 成员暂停活动/恢复：`PATCH /agents/:agent/reception {blocked}`、`agent-reception:<agent>` 记录、游标推进/不补投、丢弃 pending/claimed 派发、屏蔽时取消该成员活动 worker、流与检索事件、`state.agents[].blocked`，以及 recovery/chat/命令/点对点入队的屏蔽过滤；隔离实测 block/unblock/state 与屏蔽后聊天 `queued=0`（运行中成员即时取消的真实模型路径尚未实测）；
- 配置校验：`serve-operations` 的 Pi 配置校验改为纯 Rust（profile 字段/URL/凭据/工具/压缩/预设/工作区/active-ready 校验），不再启动 Node `check_config` 子进程；隔离启动与 `run_status=ready` 实测通过；
- 成员上下文与压缩：Rust 路由 `GET /agents/:agent/context`、`POST /agents/:agent/compact` 通过受控 `context-worker.mjs`（Pi 投影/摘要边界）执行；隔离实测 context 返回 200（messages=8、tools=14），空会话 compact=`not_needed`，默认会话 A 真实压缩 `compacted`（tokensBefore=7697），并写入 `context_compacted` 流事件；上下文历史/检查点底层实现按兼容边界保留 Node/Pi worker，不做重复 Rust 重写；
- 凭据热刷新：Rust 配置校验在环境变量缺席时回退读取 `teamharness.credentials.json`；宿主每次启动新 Pi worker / context worker / preflight 都注入当前凭据文件变量。实测父进程不设 `DEEPSEEK_API_KEY`、仅凭据文件提供密钥时，真实聊天回复 `credential ok`，真实压缩仍成功 `compacted`；已启动运行中的 worker 仍持有启动时环境；
- 真实浏览器基础验收：通过本机 Chrome（BellBridge）打开隔离 Rust 服务，首页对话流/成员/任务面板正常渲染；`/settings/` 的供应商、Agents 仓库（默认全部工具、思考强度中文档位）与宏观提示词页面正常渲染；在首页输入并点击发送真实消息，收到 Agent B 回复 `browser ok`；同一次发送后 C 的 `tool_error` 已定位为 `stop_working` 参数错误被错误判为不可恢复并终止运行，修复后 API 复测 3 成员并发上限=1 全部回复、needs_check=0；后续浏览器交互复测：设置页点击“保存为新版本”成功创建 A v2；会话设置弹窗显示三档权限与并发上限 3；成员配置弹窗打开并把思考强度改为“中”后保存，API 读取 `reasoning_effort=medium/revision=1`；上下文查看器打开并显示 A 视角聊天记录；权限弹窗点击“切换到只读”后 API `mode=read-only/valid=true`，再切回“完全访问”后 `mode=full-access/valid=true`；成员卡片点击“暂时屏蔽”后 state 显示 A blocked，点击“恢复接收”后 blocked 为空；设置页点击“保存宏观提示词”显示“系统规范已保存 · v6”；首页点击“新建会话”弹窗显示名称/工作区/权限/Agent 列表，创建 `UI create smoke`（成员 A）后会话列表为 2；会话管理点击“删除”并“确认删除”后该会话从列表消失；设置页点击“保存供应商”显示“供应商已保存（1 个）”；会话管理把 `UI rename smoke` 改名为 `UI rename done` 后 API 列表确认生效；未做其余全量 UI 交互压测；
- 工具失败恢复语义：worker `chat-tools.mjs` 的 host 路由工具（含 stop_working、handoff、点对点等）按 Node guarded 的 recoverable 码集合分类，`arguments/message/targets` 等前置错误不再终止整轮；真实模型 3 成员队列复测通过（concurrency=1，A/B/C 均回复 queue ok，needs_check=0）；
- 状态投影补齐：`state.permission`（含 valid/mode/concurrency）、`state.concurrency`、`state.agents[].blocked`、`state.agents[].compaction`（enabled/checkpoints/last_at）、`state.context_usage`（成员 tokens/window/percent，受控 context worker 计算）；隔离实测 `concurrency=3`、A 的压缩 `enabled=true/checkpoints=3/last_at=...`、状态请求约 369ms 且返回 A/B/C 用量；
- 运行时已修复若干 Windows 问题：SQLite vendor 链接、目录/文件同步、宿主工作区绝对路径、worker verbatim 路径、只读 Ledger store 桩。
- 重启恢复：隔离服务中创建会话、改名并完成真实模型回复（messages=2，speech `restart ok`）；停服后 checkpoint 清侧文件、以同一数据重启，会话标题与两条消息完整保留，`running/queued/needs_check=0`。

## 三、Rust 尚未迁移/仍有差异

1. 已启动运行中的 Pi worker 仍持有启动时环境变量；新 worker/helper 已按当前凭据文件注入（已实测）。
2. Pi worker 仍依赖 Node 业务模块（包括 `provider-settings.mjs` 对 `infrastructure/config.mjs` 的使用等）。
3. 真实浏览器其余交互全流程、全量 Node/Rust 回归及更多并发边界（运行中暂停活动、加减并发等）验收尚未完成；状态/权限额外字段需继续逐项回归。

## 四、切流前置与执行记录（2026-12-15 已执行）

1. **SQLite 侧文件**：停服后已逐库 `wal_checkpoint(TRUNCATE)` 并清理 `-wal/-shm/-journal`；主库 + 7 个会话库 `integrity_check=ok`；初始备份 `tmp/prod-backup-2026-12-15T05-25-16-561Z/`，后续重启前备份 `tmp/prod-backup-2026-12-15T05-38-52-159Z/`，release 切换前备份 `tmp/prod-backup-2026-12-15T06-41-35-867Z/`。
2. **full-access 闸门**：正式启动携带 `--enable-full-access`，默认会话 `permission=full-access/valid=true`。
3. **正式服务**：`node scripts/rust-service.mjs start`（release 构建，当前 PID 19664），`/`、`/settings/`、`/api/v2/harness`、会话列表与 `/state` 均 200；Chrome 只读核对首页与设置页正常。
4. Node 重复/无引用业务前两批已删除（第一批 `server.mjs` / `conversations.mjs` / `atomic-file.mjs`，第二批 13 个旧原型/验证文件与 `interactive-demo.mjs`，CLI `serve`/`agent`/本地 `api`/`accept` 已移除）；其余 Node 业务线与旧测试入口仍须确认后分批删除。

## 五、主人已确认的删除标准（前两批已执行）

**事实标准：只要功能是重复的，就删除。** 具体执行口径：

- 迁移验收完成后，Node 业务线与 Rust 已实现功能重复的部分一律删除，不再保留平行实现；
- 无法迁移、但兼容运行必需的部分保留，不删除（例如 Pi/Node 运行时及受控 worker、前端静态构建工具链等必要边界）；
- 执行删除前，按文件/模块列出“保留清单 + 删除清单”，逐项标注是“重复功能”还是“兼容必需”，再次向主人确认后执行；
- 删除后复跑 Rust 自足测试、隔离真实模型与浏览器验收，确认无残留引用。

正式 `8765` 已于 2026-12-15 切到 Rust；前两批 Node 重复/无引用文件与 CLI 重复子命令已删除并复测；`tests/` 目录保留为资料但已陈旧；未提交或推送。
