# 最小 L3 审阅方案

**部分执行**。本次会话用户已批准 A 本机界面验收及其登记、按钮、起停与重启，并免除本次会话同类逐项确认；A 的实际结果见下。B 真实模型请求尚未执行，也没有选定可用端点、模型和请求预算。本次授权不写入长期工作区规则。

## 现有依赖及可移植性

2026-12-07只读核对：

- Node：`/usr/local/bin/node`，v24.12.0。未安装或升级；其他版本尚未实测。工程声明的最低22.19不是全版本已通过承诺。
- Pi core和pi-ai均1.7.0，目录根：`/Users/ychyang/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works`；子目录分别pi-agent-core、pi-ai，实际ESM加载其dist/index.js。
- `PI_MODULES_ROOT`可改依赖目录。未设置时只查本机上述全局安装布局；版本必须恰为1.7.0，不匹配即停，不会联网补包或回退自研。

工程当前依赖本机既有Pi完整安装树，并非复制目录即可在空机运行。另一台机器须已有兼容Node和完整同版依赖树，再显式设置PI_MODULES_ROOT并跑正式accept；只复制两个dist目录不保证传递依赖可用。任何安装/下载另行提L3，不包含本次候选。backend使用Node内置SQLite，本机有experimental警告，移植时必须复验。

## L3-A：本机单实例控制台（已执行限定验收）

正式登记仅本工程项，运行映射以 `doc_project_startup/projects.json` 为准；`launcher.proposed.json`保留为审阅材料。实际地址为 `http://127.0.0.1:8765/`。服务只绑定127.0.0.1，拒绝不符Host/跨站Origin；这是本机界面，不提供远程认证。

登记命令具体为：

```text
/usr/bin/env HARNESS_LAUNCHER_APPROVED=1 PI_MODULES_ROOT=/Users/ychyang/.npm-global/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works /usr/local/bin/node frontend/cli.mjs serve --file backend/config.example.json --db backend/data/harness.sqlite --port 8765
```

工作目录为本工程。此命令只作为launcher配置，不直接执行。启动配置与运行态统一放在工程内 `doc_project_startup/projects.json`，launcher 的 workspace 指向工程根 `~/Documents/TeamHarness`。配置仍network=false、tools=[]，本阶段不调用模型；服务正式数据放backend/data。

本轮复用已落地的正式登记和唯一 `~/Desktop/start_projects/TeamHarness.command`，经官方 launcher 单工程 install 幂等核验；两次实际打开桌面按钮，旧PID均退出，并发 start 保持单实例。没有覆盖其他工程按钮。`TeamHarness.command.proposed`只供审阅；实际按钮由官方install维护，不复制第二份起停实现。

正式管理入口（已执行的install及可用的重启命令）：

```sh
/usr/bin/python3 /Users/ychyang/Documents/skills/skills/project-launcher/launcher.py --workspace /Users/ychyang/Documents/TeamHarness install TeamHarness
/usr/bin/python3 /Users/ychyang/Documents/skills/skills/project-launcher/launcher.py --workspace /Users/ychyang/Documents/TeamHarness restart TeamHarness --no-open
```

已验：页面打开→新增测试任务→改优先级→刷新保存→详情回显→禁网执行明确阻塞→暂停/恢复排队→取消→CLI核对同一记录→经页面删除测试任务。浏览器由主控独立于启动执行者核验。测试任务内授权不扩大禁网配置，没有模型请求。390px窄屏、Team模型互审及完整提交/独立验收链仍未验；不以本流程替代P7完整验收。

当前状态：正式配置在工程内、唯一桌面按钮存在，服务运行；当前 PID 66000，唯一监听且 HTTP 200。历史两次按钮重启 PID 为 22720→24052→24156；早期证据在 `../tmp/launcher-accept-20261207/`，正式摘要见 `../backend/acceptance.md`。未知端口占用仍应报错，不停无关进程、不静默换端口。

## L3-B：一次真实端点冒烟（独立批准）

由用户选择并确认：①授权HTTPS base URL（含正确API路径前缀，如`/v1`，不含key/query）；②明确兼容OpenAI Chat Completions协议；③模型标识；④环境变量名；⑤只允许一次请求及其可能费用。此处不预设模型名或预算。

用户在本机创建非秘密命名profile（拟议文件 `backend/config.local.json`，已忽略入库），沿用config.example.json结构，active/profile名可为smoke（示例）。credential_ref写 `env:HARNESS_API_KEY`（示例引用），不填明文key；network在明确批准后设true，tools=[]、max_turns=1、max_output=32、timeout_ms=10000、retries=0；workspace明确设工程目录。profile不新增凭据文件、不读取根auth。

用户在自己的终端设置被引用的环境变量，不把key发到聊天、命令参数、profile或日志。可用shell隐藏输入：

```sh
read -r -s HARNESS_API_KEY
export HARNESS_API_KEY
```

助手只读取非秘密profile配置，不读取/回显环境变量值。需由能继承该变量的用户终端运行命令；给聊天里的一个变量名不等于后台执行环境已有值。

候选单次调用（尚未执行）：

```sh
node frontend/cli.mjs agent --file backend/config.local.json --profile smoke --db backend/data/provider-smoke.sqlite --prompt '只回复 HARNESS_OK，不调用工具。'
```

不启动HTTP服务；仅该CLI经显式协议发一条POST `/chat/completions`。max_turns=1、无工具且不自动重试；401/未知模型/超时即停止，不换模型/端点重试。验收看status=ended、实际回复及agent_end，保存脱敏profile引用、实际回复/错误和单次执行摘要到backend，不保存key或Authorization头。一次冒烟只能证明当前端点连通，不能代表普遍可靠性、工具协作或独立互审全验通过。

L3-A已获本次会话授权并执行上述限定验收。L3-B仍缺用户选定的真实配置和请求范围，未执行；不把占位配置或禁网错误当作真实端点冒烟通过。
> 历史启动提案，命令和路径保留原样。当前入口与配置见 [工程 README](../README.md)。

