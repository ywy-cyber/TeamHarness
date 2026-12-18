# 历史：Rust 迁移前的 Node 行为基线（P0）

- 采集时间：2026-12-10 17:40–17:42（+08:00，macOS arm64，Node v24.12.0）。
- 工程：`/Users/ychyang/Documents/TeamHarness`；**不是 git 仓库**，源码摘要即版本锚点。
- 结论：离线全量验收 **147/147 通过（100%，退出 0）**；Node 源码锚点 **76 文件 / 9915 行**；旧读契约 42 项中 **33 处不等价**（已书面记录）；Rust 侧 21 crate，Node 侧 Rust 差分脚本 42 个（40 个直接 import Node 实现），仓内 `.rs` 集成测试 3 个。真实模型、真实浏览器、多用户并发、付费请求**均未验证**。
- 本文件只冻结 2026-12-10 的现状；以下旧 Node 命令须配合当时的源码，不能在当前版本运行。现行回归入口见 [README](../README.md#验收)。

## 1. 基线口径与复现

**算基线**：本机当前 Node 源码的 SHA-256/行数/mtime 清单 + 同版本下 `accept --stage all` 的退出码与逐组结果 + 已冻结的契约资产（§4）。三者合起来才是一个可复核的版本坐标。

**不算基线**：mock/注入传输、进程内 HTTP handler、合成静态页面、历史通过数、黑板题名、旧 README 的“已通过”。验收使用确定性注入传输，**不请求真实端点、不启动服务**；因此“147/147 全绿”只证明离线确定性行为，不等于真实模型或真实 UI 验收。

历史复现命令（需切回当时版本；当前入口见 [README](../README.md#验收)）：
```sh
node src/interfaces/cli/main.mjs accept --stage all          # 离线全量，隔离 tmp 库
node tests/r5-contract/replay.mjs                            # R5 CLI/HTTP 契约回放（读 expected.json）
node tests/r5-legacy-read-contract.mjs <3 个冻结二进制> baseline|strict
node tests/r6-rollback/verify.mjs                            # 需 R6_CANDIDATE_ADAPTER
```
源码摘要复现：对 `src/**/*.mjs`（排除 `node_modules`/`.next`/`out`）加 §2 的 23 个 web 入口逐文件执行
`shasum -a 256`、`wc -l`、`stat -f '%Sm'`，按 `sha256 | 行数 | mtime | 类别 | 路径` 记录。
产物目录：`tmp/p0-baseline/`（`source-manifest.txt`、`accept-all.log`、`accept-report.json`、`accept-summary.txt`、`db-before.txt`、`db-after.txt`、`db-check.txt`）。

## 2. 源码摘要

| 范围 | 文件数 | 行数 |
|---|---:|---:|
| `src/**/*.mjs` | 53 | 7297 |
| `src/interfaces/web` 关键入口/配置 | 23 | 2618 |
| **合计** | **76** | **9915** |

入口文件（完整哈希见 `tmp/p0-baseline/source-manifest.txt`）：

| 入口 | 行数 | SHA-256 前 8 位 | mtime |
|---|---:|---|---|
| `src/interfaces/cli/main.mjs` | 108 | `2ff89d2c` | 2026-12-10T14:26:32+0800 |
| `src/interfaces/http/server.mjs` | 118 | `37b6f4a2` | 2026-12-09T15:17:56+0800 |
| `src/interfaces/web/app/layout.tsx` | 20 | `64dc6ac0` | 2026-12-08T18:59:38+0800 |
| `src/interfaces/web/app/page.tsx` | 5 | `9cc17faa` | 2026-12-08T18:59:38+0800 |
| `src/interfaces/web/components/harness/harness-console.tsx` | 275 | `9472e924` | 2026-12-10T12:09:47+0800 |
| `src/interfaces/web/components/harness/use-harness.ts` | 83 | `5c42b92c` | 2026-12-09T14:53:19+0800 |
| `src/interfaces/web/lib/harness-api.ts` | 361 | `301c4499` | 2026-12-10T14:53:13+0800 |

明确未纳入：`.next/`、`out/` 构建产物，`node_modules`，`.git`，`src/interfaces/legacy-web/app.js`（非 `.mjs`），web 皮肤组件与图片。本摘要只锚定 Node 现役面；Rust 侧 21 个 crate、67 个 `.rs` / 8613 行另计，不属本节锚点。

## 3. 全量离线验收

- 命令：`node src/interfaces/cli/main.mjs accept --stage all`；退出码 **0**。
- 结果：**147 组，147 通过，0 失败，通过率 100%**。
- 报告：`tmp/accept-tKXntq/report.json`（副本 `tmp/p0-baseline/accept-report.json`，SHA-256 `3055d7b4…`）；日志 `tmp/p0-baseline/accept-all.log`。
- 报告自述：`确定性注入传输；未请求真实端点，未启动服务`；数据库为测试自建 `tmp/accept-*` 隔离库。
- 正式库核对：跑前/跑后 `backend/data/harness.sqlite{,-shm,-wal}` 与 `.blackboard/board.db{,-wal,-shm}` 的 mtime 完全一致，`diff` 为空；本轮未打开黑板库。

## 4. 既有契约资产（只读取归纳，未重跑重活）

| 资产 | 覆盖什么 | 关键数字 |
|---|---|---|
| `tests/r5-contract/expected.json`（+`requests.json`/`replay.mjs`） | V2 目录/默认与保存会话、创建与会话隔离、非法预设与空消息、404、复开读取、配置脱敏、trace 空页与查询错误、畸形 JSON 文案、静态首页响应头与正文；CLI 与 HTTP 两通道 | 14 共享 + 2 CLI + 2 HTTP 具名期望，共 **32 次入口响应** |
| `tests/r6-rollback/` | 三库（根库 + 2 保存会话）写入后交回 Node 原址复开；同键不同正文的 `/new_task`、回执重放、派发 `discarded`、历史/FTS/序号保留；候选适配器 version 1 契约 | 每库 3 条消息、2 项任务、2 条回执；报告 `tmp/r6-rollback-*/unified-report.json` |
| `docs/rust-legacy-read-contract.md` | 冻结 G146 二进制的真实回环只读切流门：旧路由、V2 查询、Node CLI/HTTP 退出码/状态/完整正文对照 | **42 项对照，33 处不等价** |
| `docs/r5-rust-sealed-api.md` | 封存库只读 API 与 `serve`、单写者 `serve-runtime` 宿主、保存会话写路由、`/new_task` 与 `/stop`、会话权限；Pi 注入传输、封存/硬链接/只读防护 | 覆盖 G60/G66/G69/G74/G79/G93/G100 各门 |

## 5. 已知不等价清单摘要（33 处，按类别归并）

| 类别 | 处数 | 性质与现状 |
|---|---:|---|
| 旧表层路由：`config`/`ready`/`tasks`/`sessions`/`team/:id` | 11 | **全部不等价**；含同 `404:not_found` 但文案不同；CLI 不传 `--path` 时默认 `/api/tasks` 同样缺该路径 |
| V2 短入口（`roster`/`tasks`/`events`/`messages`）对显式/保存会话 | 22 | 短入口缺记录返回 **200 空体**、CLI 打印 `undefined`；显式会话为 404。现有 Rust HTTP CLI 不解空响应 |
| 合计不等价 | **33** | 书面记录，暂不追平；不得为把 strict 门写绿而异动历史契约 |
| 正对照（不计入不等价） | 3 | V2 会话目录 + 默认/保存元数据完整相等 |
| scoped `not_found` 恰好等价（不计入已接路由） | 6 | 错误体相同，但不能据此宣称路由已接 |

## 6. Rust 测试与 oracle 来源

- 规模：**21 个 Rust crate**；`src/prototypes/**` 下 67 个 `.rs` / 8613 行，其中 10 个文件含 22 个 `#[test]`。
- Node 侧文件名含 `rust` 的脚本 **43 个**：`tests/rust-*.mjs` 37 + `tests/r5-rust-*.mjs` 6。其中 **42 个是测试/场景脚本，1 个是候选打包工具**（`rust-candidate-launcher.mjs`，不判等价）。
- **oracle 来源**：42 个测试中，**40 个直接 import 现役 Node 模块**（`src/application|domain|infrastructure|interfaces|prototypes`）作参照；**2 个仅以真实 Node CLI 子进程为 oracle**（`rust-cli-cutover.test.mjs`、`rust-cli-http.test.mjs`）。40 个里有 5 个只验 JS 参考实现/投影契约、不启动 Rust；**全部 42 个中实际启动并比对 Rust 制品的是 37 个**（含上述 2 个走 Node CLI 的）。
- 仓内集成测试 3 个：`team-runtime/tests/g48.rs`（189 行）与 `team-runtime-candidate/tests/g48_cancel_boundary.rs`（23 行）读 **Node 生成的** `tests/r4-runtime-fixtures.json`（2 个 case）；`root-markdown/tests/reader.rs`（72 行）为 Rust 本地文件系统断言，无 Node oracle。
- 这些 Rust 测试**不在** `accept --stage all` 的 147 组内，需另行准备构建产物/环境变量；本轮按边界未重跑。

## 7. 对“Rust 覆盖 Node”意味着什么

- **必须保持（归一化后逐字节）**：JSON 字段存在性/顺序/空值、CLI 退出码与 stdout/stderr 分流、HTTP 状态与响应头、错误码与错误文案（含 404 差异）、静态首页字节、trace 游标/分页、消息 `seq` 顺序、回执幂等与冲突、派发代次与 `discarded` 语义。`expected.json` 仅把 `{saved}`、`{timestamp}`、`{workspace}` 等易变值归一化，其余按原样比较。
- **已书面放弃/暂不追平**：§5 的 33 处（11 旧路由 + 22 V2 短入口差异）；6 处 scoped 404 相等不算路由已接。旧写路由与 CLI `agent` 不在只读门内，继续阻断，不给 Node 同库写权。
- **未验证**：真实模型/provider、真实浏览器交互、多用户并发、付费请求、正式库上的 Rust 写入、生产切流、R6 在线调度与完整候选包接管。离线通过不能替代这些验收。

## 8. 本基线不覆盖什么

- 真实模型调用与 provider 行为（含 401/超时/流式与重试的真实链路）。
- 真实浏览器与视觉/交互验收；静态页面与进程内 handler 不等于真实 UI。
- 多用户并发、跨进程争用、生产规模锁竞争与长时运行。
- 付费请求、正式凭据、正式服务起停与切流操作。
- Rust 对正式 `backend/data/` 的读写、在线调度及 R6 生产回退演练。

## 基线解冻登记（2026-12-10）

基线冻结后，`src/application/agent.mjs` 因为修"工具拒绝被当成致命错误导致整轮 error、无可见回复"被修改两次。**这次解冻是记账过的，不是悄悄改动。**

| 序 | sha256 | 字节 | 触发原因 |
|---|---|---|---|
| 冻结基线 | `6492fa7c6aeb9d48af6d859742858d596f1cc5a77f49f156a765ba7f8338b1ec` | 10949 | `tmp/p0-baseline/source-manifest.txt` 记录值 |
| 第 1 次 | `283bc54b42dfeaf98382035ea00ef2777992f978c8e8c3cc1a5c379e6e0e5ec4` | 11266 | 工具拒绝改 `recoverable`；`runAgent` 先判 `terminalTool` |
| 第 2 次 | `dd8251d7b8059559eb1ebcb3d971aa15eb9b1c7fe89a35d75227596bb8475fb8` | 11740 | `advisory` 不进 `pendingRepairs`/`unresolved` |

**为什么必须记账**：该工程没有 git，冻结基线只存了 sha256/mtime/size，**没有内容副本**，所以这次编辑**不可回滚**。两次编辑后各跑一次全量验收，均 146/146、退出码 0。裁定理据见 `docs/rust-cutover-rulings.md` 第三节。

**纪律更正**：从今往后，冻结口径必须是"内容副本（如 `tmp/frozen-<ts>.tar`）+ 哈希"，只存哈希的冻结只能证明"变了"，不能恢复。教训入库 #1182。
