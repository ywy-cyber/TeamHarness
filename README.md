# TeamHarness

在一个本机会话里，让多个 Agent 共享工作区、各自保留上下文，并行推进一个或多个目标。用户可以在主对话看进展、在问题卡上做决定，也可以点成员名回到消息发出时的上下文。

**已有服务？** 打开 [本机工作台](http://127.0.0.1:8765/)，在「Harness 管理」配置供应商、模型和 Agent，在会话管理中选择成员、工作区和权限。用实际成员 ID 替换下面的示例：

```text
/goal @Build @Review 修复导出失败，分别提交复现步骤、修复和复核证据
/goal @Review 独立检查安装说明，列出无法验证的步骤 --non-blocking
```

两行可以一起发送。第一行由两人共同推进；第二行不等待第一个目标完成，但同一成员一次只执行一个前台派发。非阻塞表示不等用户裁决，不表示自动通过验收。

| 想做什么 | 入口 |
|---|---|
| 对话、管理目标、答复问题、过滤事件、回看上下文 | [工作台与协作](docs/workflow.md) |
| 给运行中的目标补充信息、确认续跑和排查待命 | [Goal V2 应用接入与排障](docs/goal-v2-guide.md) |
| 配置模型、预算、Agent、提示词和 Skills | [配置指南](docs/configuration.md) |
| 绑定目录、选择权限、排查 Bash 不可用 | [工作区](docs/session-workspace.md) · [权限](docs/harness-permissions.md) |
| 了解广播、私信、异步回执和目标报告 | [工具协议](docs/tools.md) |
| 接入脚本、排查运行状态 | [HTTP 与 CLI](docs/API.md) · [运行时与存储](docs/runtime-boundaries.md) |
| 组织可复现的独立测试 | [验收流程](docs/acceptance-campaign.md) · [题库](tests/manual-acceptance-cases.md) |

离线防御评估：[10 名 DeepSeek 成员的日志审查镜像](docs/log-review.md)。

## 首次安装

以下命令在仓库根目录执行，使用 Node.js 24、npm、pnpm 和支持 Rust 2024 edition 的稳定版 Cargo。Rust 服务提供静态页面和 API，Node 运行 Pi worker。只在受信任的本机使用，不要把服务直接暴露给公网。

```sh
npm ci --ignore-scripts
pnpm --dir src/interfaces/web install --frozen-lockfile
for crate in r5-sealed-api team-runtime-host sqlite-manual-dispatch; do
  cargo fetch --locked --manifest-path "src/prototypes/$crate/Cargo.toml"
done
mkdir -p var/data var/workspaces/default
test -f configs/teamharness.json || cp configs/teamharness.example.json configs/teamharness.json
test -f var/data/harness.sqlite || node src/interfaces/cli/main.mjs init-db --db var/data/harness.sqlite
node src/interfaces/cli/main.mjs config --file configs/teamharness.json
```

示例关闭供应商联网。实际对话前按[配置指南](docs/configuration.md)核对端点、协议和模型，设置凭据引用对应的环境变量并明确启用 `network`。不要提交实际配置、环境变量值、会话库、工作区或测试日志。

## 构建和启动

每次使用新的发布目录。首次安装先完成上面的依赖准备；打包阶段使用离线、锁定的 Cargo 构建。以下示例在同一个终端依次执行，任一步失败都不要切换服务。

```sh
release="var/releases/local-$(date +%Y%m%d-%H%M%S)"
pnpm --dir src/interfaces/web build
node scripts/build-cutover-package.mjs --release --out "$release/package"
node scripts/verify-cutover-package.mjs --out "$release/package"
cp -R src/interfaces/web/out "$release/web"
node scripts/serve-persistent.mjs "$release"
```

正式入口固定为 `127.0.0.1:8765`。更新前先构建验证，再确认所有会话和后台作业空闲、停止旧服务，最后执行启动命令。重启已有版本时把 `release` 设为实际目录，不要重新初始化数据库。发布包须与本机平台、架构和 Node 版本匹配。

**2 核、4 GiB 内存、10 GiB 磁盘**：在同平台构建机打包，目标机只部署已验证的发布包、静态页面、启动脚本及所需配置和数据，不复制整个 `var/releases`、构建缓存或测试目录。定期用 `du -sh var/*` 检查磁盘占用。用下面的命令替代普通启动：

```sh
TEAMHARNESS_SESSION_LIMIT=2 node scripts/serve-persistent.mjs "$release" --memory_limit 3072
```

- `TEAMHARNESS_SESSION_LIMIT` 只限制每个会话的自动派发并发，不改写已存配置；不设置时仍默认 3、可调 1–8。
- `--memory_limit` 设置所有会话共享的内存预算（Linux、macOS）。整数单位 MiB，范围 1–65536；启动脚本也接受 `3GiB`。参数优先于 `TEAMHARNESS_MEMORY_LIMIT`，常驻服务两者均未设置时不启用。需重新构建发布包。
- 启动前按服务进程树 RSS 计算余量，保留 128 MiB 缓冲。Linux 同时检查系统可用内存及可见的 cgroup v2 各级限额，扣除 `inactive_file` 缓存。跨会话启动时 Worker 和 Bash 分别暂留 192 和 64 MiB，各最多同时起步 4 个，约 500 ms 后按实际占用计量。预检和上下文助手运行期间沿用 Worker 预留。
- 服务 RSS 达到预算的 80%，或 Linux 可见的任一级受限 cgroup 工作集达到该级上限的 80%，跨会话暂停新工作，直到所有指标都低于 60%。启用预算后，每轮模型请求附带临时 UTC 时间、服务 RSS、占比和准入状态，不写入历史。cgroup 还可能包含其他服务，因此 RSS 占比不高时也可能暂停。
- 自动派发保留在队列中，约每秒重试；手动运行不足时返回 HTTP 503 `memory_limit`。新模型请求和工作工具最多排队 60 秒，超时分别报告 `memory_wait_timeout`（未发送）和 `memory_limit`（未执行）。等待不消耗请求或 Bash 执行时限。沟通、确认和停止工具不排队；停止可取消等待。`state` 提供 `memory_limit_mib`、`memory_blocked` 和 `worker_resources`，采样值以字节为单位。
- 启用预算后 Node 老生代上限为 512 MiB，新生代半空间上限为 16 MiB（均不是 RSS 上限）。聊天 Worker 在堆或 RSS 偏高、收到回收请求或达到 `TEAMHARNESS_WORKER_TURNS`（默认 64）时，等工具轮结束、历史提交后退出。宿主确认代次、派发归属和最后一条工具回执，再从同一派发继续。每派发 5 分钟内最多重启 3 次，超出则等待。异常死亡没有安全检查点时进入 `needs_check`，不能假定工具没有执行。
- 看门狗通常每 500 ms 采样，压力升高时缩至 150 ms。达到 90% 时优先回收大 Bash 或无待处理副作用的大 Worker；达到 95%、高压且增长过快或余量不足 64 MiB 时扩大候选。宿主只终止自己管理的 Bash 进程组或单个 Worker，不杀宿主进程组。紧急终止分别记为 `bash_memory_limit` 和 `worker_memory_limit`，须核对部分效果。`TEAMHARNESS_PER_BASH_MB=1792` 可另设单命令 RSS 阈值。
- 采样可能漏掉瞬时峰值。Linux 若有 cgroup v2 委派权限，可将 `TEAMHARNESS_JOB_CGROUP` 指向 `/sys/fs/cgroup/` 下预先配置有限 `memory.max` 的可写专用叶组，例如 4 GiB 容器里给作业组 3072 MiB，API 和 Rust 宿主留在组外。Worker、辅助进程与 Bash 在执行前移入该组。未委派时不要设置；不自动修改系统配额。运行期间不要删除数据目录中的 `.teamharness-memory-*.lock`。
- Unix 服务及其子进程将 `RLIMIT_CORE` 软硬限设为零，避免普通崩溃转储占满磁盘。工作区文件系统可用空间低于 256 MiB 时拒绝新 Bash、写入和编辑，返回 `disk_pressure`。不扫描删除用户文件；文件系统可用量不代表 Pod 临时盘配额，也不能限制已启动命令的写入量。

常驻启动脚本默认允许选择完全访问，已选此档的会话重启后继续生效，其他会话不会自动升权。完全访问的 Bash 可使用宿主账号的文件和网络权限，无逐条审批。不信任成员或工作区时，请用 `TEAMHARNESS_ENABLE_FULL_ACCESS=0 node scripts/serve-persistent.mjs "$release"` 关闭此档。

普通重启保留会话和文件。专用 `work` 调试重置与独立验收不是普通启动步骤，见[隔离规则](docs/acceptance-campaign.md)。

## 验收

```sh
node --test --test-concurrency=1 tests/v9-goal-web.test.mjs tests/rust-pi-chat-tools.test.mjs tests/rust-pi-direct-tools.test.mjs tests/chat-skills.test.mjs tests/pi-async-tools.test.mjs
cargo test --locked --manifest-path src/prototypes/parse-command/Cargo.toml
cargo test --locked --manifest-path src/prototypes/permission-policy/Cargo.toml
cargo test --locked --manifest-path src/prototypes/team-runtime-host/Cargo.toml
cargo test --locked --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
```

以上是针对现行路径的回归，不代表所有历史夹具或真实供应商已通过。涉及运行链路时，保留复现、失败回执、修复前后对比；再用隔离会话验证真实模型、工具副作用、UI 和 API，明确记录未能验证的部分。历史迁移材料见[归档](docs/archive/README.md)，不用于安装或判定当前功能。
