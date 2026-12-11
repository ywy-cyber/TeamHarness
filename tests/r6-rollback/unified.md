# R6 统一候选三库回退

## 经 project-launcher 往返

先用 G85 入口生成 G155 同源隔离包（v2）。为整轮选择一个空闲的高位回环端口，打包与验收使用同一个端口。

```sh
port=59932
node tests/rust-candidate-launcher.mjs pack "$port" > tmp/r6-bundle.json
node tests/r6-rollback/unified-verify.mjs --launcher "$(jq -r .workspace tmp/r6-bundle.json)" "$port"
```

验收通过官方 Node HTTP 在临时 workspace 建根库和两个保存会话，再依次通过同一 launcher 项目启动 Rust 和 Node。父验收端和 Rust 桥接各自执行 G155 `preflight` 并核对同一清单摘要；桥接用输出的 `build` 和 `piNode` 启动真实候选，不回退到裸 Node。每阶段检查唯一监听 PID、重复启动复用 PID 和首页字节。交接前等待进程组退出，断言端口已释放，对三个原 inode 做 SQLite checkpoint 并核对派发空闲。Rust 阶段还实际探测三个 inode 写锁都已持有，并在退出后探测锁已释放。

重放原有 G80 `/new_task` 用例。逐库等待包内 Pi 的注入传输进入 `pi_waiting`，硬停止后比较历史、回执、派发、流和索引，最后一次停机后复查持久化结果。报告为 `tmp/r6-rollback-*/unified-report.json`，记录每阶段的进程、端口、包摘要、`piNode` 及三个库的检查结果。这是同源包接入既有离线往返的证据，不是 `serve-operations`、在线 provider 或生产切换验收。

G79 提交后，从工程根运行 `node tests/r6-rollback/unified-verify.mjs /绝对路径/debug`。传入同一次离线构建的 `teamharness-r5-sealed-api`、`teamharness-team-runtime-host` 和 `teamharness-sqlite-manual-dispatch` 所在目录。三个 Cargo manifest 分别位于 `src/prototypes/r5-sealed-api`、`src/prototypes/team-runtime-host` 和 `src/prototypes/sqlite-manual-dispatch`。

正式 Node CLI 创建根库和两个原始 UUID 库，写入逐库基线。适配器用 `serve-runtime` 启动一个统一候选，在临时回环端口向三条公开会话路由用相同请求键提交不同的 `/new_task`，逐库验证重放、冲突、注入 Pi 启动和公开停止。独立探针检查每个设备号与 inode 对应的候选锁文件，第二候选必须因物理锁退出。适配器等候干净退出和进程组清空；验证程序在接回 Node 前后通过同一组打开的文件描述符确认路径身份。

Node 接管逐库核对历史、消息、任务、回执、派发、顺序流和索引，随后在原址继续写入并重放。报告位于 `tmp/r6-rollback-*/unified-report.json`。测试补入 `fixture` roster 以满足候选宿主的启动约束，并保留 Node 原生的 `default` 历史与 roster。报告保留候选任务的 `team_id`，断言按 Node 公开响应实际比较。

`unified-adapter.mjs` 也可单独运行，参数为同一个构建目录。stdin/stdout 采用 G67 的 version 1 包装，输入三库须使用上述统一候选的物理布局和 fixture 标记。

G79 提交后的离线构建实测三库均通过。每库最终有 3 条消息、2 项任务和 2 条回执。合计 6 条已取消派发行均在 Node 续写后保留。复验报告为 `tmp/r6-rollback-RerJwW/unified-report.json`，二进制 SHA-256 见 `tmp/g80-unified-binaries.log`。
