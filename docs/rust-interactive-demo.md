# Rust 后端可交互演示

用途：让老板在浏览器里点开一套**由 Rust serving 路径承载**的会话，验证真实模型对话与工作区 `read`，不改正式 `8765`、不读写正式库。不是切流入口，也不是发布授权。

## 起停

```sh
cd tmp/interactive-demo/TeamHarnessInteractive
node ../../../scripts/interactive-demo.mjs prepare 59431   # 重build + 重建隔离库/配置

python3 ~/.codex/skills/project-launcher/launcher.py \
  --workspace ~/Documents/TeamHarness/tmp/interactive-demo \
  start TeamHarnessInteractive --no-open
python3 ~/.codex/skills/project-launcher/launcher.py \
  --workspace ~/Documents/TeamHarness/tmp/interactive-demo stop TeamHarnessInteractive
```

`prepare` 之后必须经 `project-launcher` 启动；监听进程是 Rust 二进制本身，`launcher.py` 的就绪判定依赖这一点。

## 构成

| 项 | 位置 | 说明 |
|---|---|---|
| 二进制 | `tmp/interactive-demo/TeamHarnessInteractive/build/debug/` | 由当前源码离线 `cargo build --offline --locked` |
| 会话库 | `.../harness.sqlite` 与 `harness.sqlite.conversations/` | 每次 `prepare` 重建，含默认会话与「Rust 演示」保存会话 |
| 工作区根 | `.../workspace/` | 含 `README.md`、`notes.md`，供 `read` 演示 |
| 模型配置 | `.../config.json` | 单一 profile `baizhi-deepseek-flash`，`credential_ref` 仍为 `auth_tokens:baizhi_api_key`，密钥不落盘 |

## 启动前置约束

`serve-operations` 拒绝在库旁存在 `-wal`/`-shm` 时启动。manifest 的 `prepare` 步骤（`run.mjs clean`）会在启动前对目录内全部 `.sqlite` 做 `wal_checkpoint(TRUNCATE)` 并清除 sidecar；不要在服务运行中手动执行。

## 已验证 / 未验证

- 已验证：Rust HTTP 全量 serving、真实 `deepseek-flash` 对话、`broadcast_to_team` 发言落库、根句柄 `read` 读到工作区文件、另一成员独立复核、离线全量 147/0。
- 未验证：长时间运行、并发多会话、写工具（`write`/`edit`/`exec` 未配置）、崩溃恢复、正式切流。
