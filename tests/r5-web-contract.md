# R5 正式 Web 公开接口覆盖

从工程根运行 `node tests/r5-web-contract.mjs` 检查 Node。事先需要 `src/interfaces/web/out/index.html` 和关联导出资源。按需运行 `pnpm --dir src/interfaces/web build` 生成导出。

对待验 Rust 源码执行一次离线构建，再把三个待验二进制传给同一个检查。以下命令同时运行 Node 基线和 Rust 实际回环 HTTP。

```sh
artifact_dir="$PWD/tmp/r5-web-contract-target"
for crate in r5-sealed-api team-runtime-host sqlite-manual-dispatch; do
  cargo build --offline --locked --manifest-path "src/prototypes/$crate/Cargo.toml" \
    --target-dir "$artifact_dir" || exit 1
done
node tests/r5-web-contract.mjs \
  "$artifact_dir/debug/teamharness-r5-sealed-api" \
  "$artifact_dir/debug/teamharness-team-runtime-host" \
  "$artifact_dir/debug/teamharness-sqlite-manual-dispatch"
```

两端分别使用 G56 离线配置、新建的默认库和保存会话库。Node 经过正式 HTTP handler 和 session admission，Rust 通过 `serve-runtime` 在临时回环端口监听，并在测试结束后退出。每项探针输出 `OK` 或 `GAP`，有缺口时退出码为 1。预建保存会话和 Agent 第一个版本使后续角色和读取探针可以独立发现缺口。

检查 `/`、带保存会话参数的首页、首页直接引用的本地脚本、样式和图标的响应字节、媒体类型及主要响应头。公开 API 检查会话目录、默认及保存会话历史、最近 trace、只读权限变更和隔离、角色绑定和拒绝、全局 Agent 版本库、默认及保存会话的空闲 `POST …/stop` 回执、搜索、离线运行拒绝、聊天校验和会话创建。

37 项矩阵省略 Pi worker 注入参数，检查停止回执及历史保持。完整矩阵通过后，同一次测试命令使用相同二进制和数据库，以注入传输验证运行中的角色变更。浏览器交互、launcher 和正式数据另有验收范围。

2026-12-10 实测 Node 37/37，施工中的 Rust 离线构建为 13/37。Rust 能返回两个首页 URL、脚本和样式，也能读回保存会话合成历史。差异包括图标媒体类型、会话目录和创建、真实 Node 默认命名空间的成员投影、未初始化轨迹的首屏读取、权限、角色、Agent 库、公开停止、搜索和手动运行。完整探针输出见 `tmp/g75-web-contract.log`。

## Rust 冷启动读面（G83/G84）

在上面的测试命令中加入 `--cold-start`，可单独验收浏览器启动所需的读取。测试以 Node 创建两库和真实目录记录，保存会话预置只读权限及 Agent 版本绑定。Rust 使用同一个 `serve-runtime`，从夹具目录的 `fixture-config.json` 读取离线配置，从各原路径数据库读取目录、会话元数据、历史、权限、角色和全局 Agent 版本。没有运行记录的新会话可读取空轨迹。

交互终端设置 `TEAMHARNESS_G75_BROWSER=1` 后执行该测试。Rust 冷启动探针通过后会打印合成保存会话的回环 URL。可在 Chrome 验证保存会话直达、刷新和默认首页。按 Enter 关闭测试进程。

本轮冷启动 Node 和 Rust 各通过 24/24。Chrome 实测保存会话直达和刷新均显示 B 与保存历史，默认首页显示 A/B/C 与默认历史。完整契约 Node 37/37，Rust 26/37。剩余 11 项涉及权限、角色和 Agent 库的写入及后续读回，以及搜索、手动运行与创建会话。证据见 `tmp/g83-cold-start.log`、`tmp/g83-browser.log` 和 `tmp/g83-web-contract-full.log`。

## Rust 创建保存会话（G87/G89）

在测试命令中加入 `--create-flow`。候选接收现役 Web 的 `{title, agents}`。它在独立文件内用根库的现有表和索引定义初始化空库，提交并同步后启动新会话宿主，再由根宿主事务发布目录项。目录发布成功后，同一 HTTP 进程即可路由聊天。启动时按已提交目录恢复路由，允许合成运行库读取正常 SQLite sidecar。

专项注入子库唯一键冲突和根库触发器零行发布。两处失败后，目录和会话数据库文件集合保持原状。同一请求体重试成功。验收覆盖两名 Agent 的 Pi 注入运行、隔离候选退出重启、再次聊天和正式 Node 应用从原路径复开。可设置 `TEAMHARNESS_G75_BROWSER=1` 在重启后的隔离候选上运行 Chrome 检查。

现役创建请求无幂等键。已知回滚可以重试。若提交后客户端丢失响应，应先核对目录，重发可能创建同名会话。强杀进程可能留下未登记的暂存文件或子库，需要在停机维护窗口核对。G87 完整契约 Node 37/37，Rust 27/37。证据见 `tmp/g87-create-flow.log`、`tmp/g87-browser.log` 和 `tmp/g87-contract.log`。

## 合并 Agent 版本与角色写入（G105/G108）

Agent 新版本通过根库的同一宿主写入，成员角色通过会话的同一宿主写入。角色引用从根库只读校验。成员角色真正改变时，目标成员的绑定、旧派发失效和等待清理在同一事务提交，随后由宿主取消旧 Pi。重复设置相同绑定保留当前执行，工作区角色文件仍返回 `instructions`。

统一候选含 G104 手动运行接线，Node 和 Rust 各通过 37/37。追加的 Pi 探针覆盖旧派发写失败时角色一并回滚、原请求重试、默认会话继续运行及 Node 复开。证据见 `tmp/g108-web-contract.log`。
