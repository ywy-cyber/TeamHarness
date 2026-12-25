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
- 自动派发保留在队列中，约每秒重试；手动运行不足时返回 HTTP 503 `memory_limit`。Agent 工作工具排队最长 60 秒，超时返回 `memory_limit`（未执行）；沟通、确认和停止不排队。Bash 执行超时从启动时算起。`state` 的 `memory_limit_mib` 和 `memory_blocked` 显示预算及当前会话是否在等内存，停止操作可取消等待。
- Bash 运行中约每 500 ms 检查内存。余量低于 64 MiB 时，宿主尝试终止本会话中最大的 Bash 进程组（RSS 至少 64 MiB），跨宿主每个采样间隔至多一次。默认不平分预算；可用 `TEAMHARNESS_PER_BASH_MB=1792` 单独限制每条命令的 RSS（MiB）。被终止的调用返回 `bash_memory_limit`，可能已有副作用，不会自动重跑。
- 采样可能漏掉瞬时峰值，不能代替容器或 cgroup 的硬限制。运行期间不要删除数据目录中的 `.teamharness-memory-*.lock`。

默认不开放完全访问。仅在信任成员和工作区时，才用 `TEAMHARNESS_ENABLE_FULL_ACCESS=1 node scripts/serve-persistent.mjs "$release"` **替代**普通启动。该开关允许选择此档，不会把所有会话升权。完全访问的 Bash 可使用宿主账号的文件和网络权限，无逐条审批。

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
