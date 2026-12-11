# R5 CLI / HTTP 契约基线

从工程根执行 `node tests/r5-contract/replay.mjs`。Node 24.12.0 实测 14 个共享步骤、2 个 CLI 专属步骤、2 个 HTTP 专属步骤，共 32 次入口响应。附加 `--print` 可把当前观测输出到 stdout，便于审查基线差异。

Rust 候选可直接读 `requests.json` 和 `expected.json`。按通道各用一份初始空数据库。应用 `setup.config`，把 `{workspace}` 改为已存在的隔离目录，并将 `setup.staticIndex` 存为测试静态首页。HTTP 请求的 Host 采用 `setup.host`，若候选使用临时监听端口则改成其实际 Host。

- 按 `steps` 的顺序执行。`cli` 数组只在 CLI 执行。其余共享步骤用同样的 `method`、`path` 和可选 `body` 调用 CLI `api` 和 HTTP。`only` 限定通道，`raw` 是原样 HTTP 请求体。
- `bind` 捕获创建结果的 `id`，每个通道独立维护绑定。用真实 ID 替换后续路径中的 `{saved}`。`reopen` 要求关闭并原路径复开各自的数据库。Node CLI 每步已经是新的进程。
- 比较响应前递归把绑定 ID 的整值替换成 `{saved}`，把等于临时目录的 `workspace` 替换成 `{workspace}`。对 `created_at`、`updated_at`、`at` 保留 `null` 和 `0`，把正的安全整数替换成 `{timestamp}`。数组顺序、消息序号、空值和错误字段原样比较。
- `select` 为 JSON Pointer 列表。所选字段必须存在，输出以指针为键。无 `select` 则比较完整响应体。`shared` 保存 CLI 退出码、输出流、HTTP 状态和公共 JSON 响应体，共享步骤的应用层响应头见 `apiHeaders`。头名转小写。`cli` 和 `http` 保存各自专属响应。畸形 JSON 的错误文案记录 Node 24.12.0 实测值。

基线覆盖默认旧路径与显式 `default` 路径、保存会话及消息隔离、复开读取、错误码、配置脱敏、公开 trace 空页及查询校验、静态首页响应头。使用验收套件的 `settingsFor` 和请求监听器夹具。HTTP 证据覆盖真实请求处理器，静态首页为合成文件。实际监听、浏览器、启动器、非空 trace 和 Rust 候选的差分验证属于后续 R5 验收。
