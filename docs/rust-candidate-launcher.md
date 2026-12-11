# 隔离 Rust 候选启动

先准备 `src/interfaces/web/out`，必要时运行 `pnpm --dir src/interfaces/web build`。在工程根执行以下命令。替换示例端口时，选用一个空闲的 `49152` 至 `65535` 端口。

```sh
node tests/rust-candidate-launcher.mjs pack 59185
```

记下输出的 `workspace`、`build` 和 `piNode` 绝对路径。打包命令先复制项目运行源码、当前 Web 导出和现有 Pi 1.7.0 安装依赖树到隔离包，不安装依赖。三个 Rust 二进制从隔离 `snapshot` 以同一 Cargo target 目录离线构建，使 `CARGO_MANIFEST_DIR` 指向包内 JS，而不是施工树。临时 `doc_project_startup/projects.json` 只登记 `TeamHarnessCandidate`。

`bundle.json` v2 固定二进制、JS worker/adapter、Pi 依赖、Web、包装入口和 Node 解释器的 SHA-256，以及合成 SQLite 库的设备号及 inode。`preflight` 拒绝旧清单、内容篡改或编译来源不在当前包的二进制，并实际用包内 Node 入口加载 Pi 和关键模块。此 Node 入口固定 `PI_MODULES_ROOT` 并拒绝包外 JS 加载，不继承 `NODE_PATH` 或 `NODE_OPTIONS`。包绑定生成路径，不能搬家复用；清单是本机可信文件，不是签名或 OS 沙箱。Node 解释器是已校验的本机依赖，不是跨机可移植包。

```sh
node tests/rust-candidate-launcher.mjs preflight "$workspace"
launcher="$HOME/.codex/skills/project-launcher/launcher.py"
python3 "$launcher" --workspace "$workspace" start TeamHarnessCandidate --no-open
python3 "$launcher" --workspace "$workspace" status TeamHarnessCandidate
curl --noproxy '*' -fsS http://127.0.0.1:59185/__candidate_health
python3 "$launcher" --workspace "$workspace" stop TeamHarnessCandidate
```

启动器识别监听固定回环端口的包装进程。包装进程用现有 `serve-runtime` 在独立回环端口启动 Rust，通过 GET 转发页面、资源和 API。健康检查核对首页字节、合成成员和空闲队列。停止时先关闭监听，再关闭 Rust 的 stdin 并等待进程树退出，最后对同一合成库做 SQLite checkpoint。Rust 的下次启动要求库旁没有 WAL 或 SHM 文件。

正式配置和数据库路径均不属于这个清单。临时入口只转发 GET，向 Rust 显式传入 `--pi-node` 的包内路径，不配置在线 provider。本命令只验应用启动和只读健康，不是正式切换或生产回退入口；三库排空、写者交接和写后回退仍依赖已有 R6 合成链路与 `maintenance cutover-audit`。

专项验收如果直接启动 Rust，须同时传同一次 `preflight` 输出的 `build` 和 `piNode`；只换二进制目录或用普通 `node` 不算验同一制品。例：用原 G126 Node runner 对同一包的两种 Rust 入口执行本机 TLS/SSE 合成 handoff（端口取空闲的非正式端口）：

```sh
export R5_HANDOFF_DEBUG="$(jq -r .build < bundle-output.json)"
export G155_NODE_SHIM="$(jq -r .piNode < bundle-output.json)"
export R5_HANDOFF_OPERATIONS_PORT=59427
node --test --test-isolation=none \
  --import 'data:text/javascript,Object.defineProperty(process,"execPath",{value:process.env.G155_NODE_SHIM})' \
  tests/rust-pi-handoff.test.mjs
```

这里的 `bundle-output.json` 是 `pack` 或 `preflight` 的 stdout，不是包内 `bundle.json`。G126 仍验证实际 Pi 和公开协议；这条命令不证明 G152 的 401 终态，也不准许切正式服务。
