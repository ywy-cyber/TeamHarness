# Harness 级 system 提示词（独立配置层）

P2 落地说明。口径 B：只改 Rust 候选实现及其自带 Node worker；现役 Node 应用（`src/application/`、`src/infrastructure/`、`src/domain/`、`src/interfaces/`）冻结不改。

## 一、勘察结论：落点在 Node worker，不在 Rust

Rust 主候选与宿主**不组装任何提示词文本**，只把配置路径与派发 prompt 传给 Node worker：

| 环节 | 位置 | 做什么 |
|---|---|---|
| 宿主起 worker | `src/prototypes/team-runtime-host/src/main.rs:143-150` | 以 `pi-worker.mjs`、dispatch id、generation、fixture、provider 配置绝对路径起 Node 进程 |
| worker 取配置 | `src/prototypes/team-runtime-host/pi-worker.mjs:82-83` | `candidateProvider(providerFile, modelScope)` 得到 `settings`（不走 provider 时用 `settingsFor`） |
| **提示词组装（本次落点）** | `src/prototypes/team-runtime-host/provider-settings.mjs:7-26` | 从配置文件取 profile，产出 worker 的 `settings`；原实现 `system_prompt` 直接等于 profile 的值 |
| 提交给模型内核 | `src/prototypes/team-runtime-host/pi-worker.mjs:134` | `piAgentKernel.execute(settings, prompt, ...)` |
| system 消息渲染 | `src/application/agent.mjs:85`（冻结代码，只读参照） | `new Agent({initialState: {systemPrompt: settings.system_prompt, ...}})`，由 Pi 1.7.0 作为唯一 system 消息发出 |
| 线上 wire 格式 | `src/infrastructure/provider.mjs:31-32`（冻结，只读） | `{role: 'system', content: ...}` |

现役 Node Team 路径（冻结，只作契约参照）的三合一来源：

| 来源 | 位置 | 说明 |
|---|---|---|
| 代码常量 | `src/application/team-runtime.mjs:4-12` | `TEAM_INSTRUCTION` 7 句团队约定 |
| profile | `configs/teamharness.json:33` 等 | `profile.system_prompt` |
| 工作区文件 | `src/infrastructure/project-instructions.mjs:53-66`（拼装在第 63 行） | 工作区 `AGENTS.md` / `CLAUDE.md` 内容 |
| 拼装函数 | `src/application/team-runtime.mjs:14-21` | `teamSettings` / `renderTeamSettings` 把前两者用 `\n\n` 拼进同一个 `system_prompt` 字符串 |

结论：候选路径此前只有 `profile.system_prompt`，既没有 harness 常量层、也没有工作区文件层；本次把 **harness 层** 独立出来，落在候选自己的 Node worker 组装函数 `candidateProvider`，Rust 源码一行未改。

## 二、三层语义与配置

```
harness_system_prompt   ← 本层（部署配置顶层对象，只读；项目层/个人层不得覆盖）
      ↓ 打底
profile.system_prompt   ← Agent 个人层（每个 profile 自己的 system_prompt）
      ↓
工作区指令              ← 项目层（AGENTS.md / CLAUDE.md；候选路径暂未加载，见「五」）
```

配置示例见 `configs/harness-system-prompt.example.json`（新文件，未改 `configs/teamharness.json` 现役值）：

```json
{
  "harness_system_prompt": {
    "source": "harness",
    "version": 1,
    "prompt": "……"
  },
  "profiles": {
    "p": {"system_prompt": "个人提示词", "...": "其余 profile 字段不变"}
  }
}
```

- 字段名：`harness_system_prompt`，位于配置文档**顶层**，与 `profiles.<name>.system_prompt` 分离。
- 允许键：`prompt`（必填，≤20000 字符）、`version`（正整数）、`source`（非空字符串）；其余键显式报错。
- 省略整个对象时使用默认 harness 文本（见第四节）。
- 组装结果：`【Harness 系统约定…】\n<harness 文本>\n\n【Agent 个人提示词…】\n<profile.system_prompt>`。个人内容只追加在独立分段，不再与 harness 混写在同一段。

## 三、项目层覆盖的显式拒绝

拒绝发生在 `src/prototypes/team-runtime-host/harness-system-prompt.mjs` 的 `assertNoHarnessOverride`，由 `readHarnessSystemPrompt` 调用：

1. **项目配置 profile 覆盖**：`profiles.<name>.harness_system_prompt` 存在 → `HarnessError('permission', '项目配置 profile <name> 不得覆盖 harness_system_prompt；该字段属于 harness 层，只读')`。这是生产路径：`candidateProvider`（`provider-settings.mjs:10`）先调用 `loadHarnessSystemPrompt`，在 `loadProfiles` 之前就以 `permission` 拒绝。
2. **项目层对象覆盖**：`readHarnessSystemPrompt(document, {projectLayer})` 的 `projectLayer` 携带该字段 → 同样 `permission` 拒绝。为将来项目层合并预留同一拒绝点。
3. 冻结的 `src/infrastructure/config.mjs:53` 对 profile 内未知字段本来也会报 `config`，但那是泛化校验；本次在候选层给出更具体的 `permission` 拒绝。

## 四、默认值选择与理由

默认取 **7 句团队约定**（`src/application/team-runtime.mjs:4-12` 的 `TEAM_INSTRUCTION` 同文冻结快照），见 `harness-system-prompt.mjs` 的 `DEFAULT_HARNESS_SYSTEM_PROMPT`。

理由：

- 这 7 句是**harness 级协议**（广播、停止、任务原语、队友对等），与具体 Agent 身份无关，符合「最底层、不轻易更改」的定位。
- 现役 Node Team 会话已通过 `teamSettings`（`team-runtime.mjs:14-17`）预置这 7 句；候选采用同文默认值，使 Rust 候选与现役语义对齐，而不是引入新的提示词语义。
- 不拿 `profile.system_prompt` 当默认：那是 Agent 个人层，拿它打底会让 harness 层退化为个人提示词的副本，违背分离目标。
- 快照是**有意复制**而非 import：现役代码改动不会悄悄改变候选的 harness 层；需要同步时显式改候选这一份并留痕。

## 五、验证

```sh
cd /Users/ychyang/Documents/TeamHarness
node tests/rust-harness-system-prompt.mjs
```

该测试在 `tmp/` 下建临时配置与工作区、结束即删，不读正式库、不起服务、不发真实网络请求。5 项断言：

1. 默认 7 句打底，且 harness 段在前、个人段在后；
2. 顶层 `harness_system_prompt` 生效并取代默认文本；
3. `profiles.<name>.harness_system_prompt` 覆盖被 `permission` 拒绝；
4. `projectLayer` 覆盖被 `permission` 拒绝；
5. 用注入 transport 走真实 `runAgent`，线上请求首条消息 `role=system` 且同时含 harness 文本与个人文本（原有内容不丢），且 harness 在前。

实际运行结果：5 项全部 PASS。Rust 侧未改，故未重跑 Cargo（本机 `cargo` 不在 PATH，二进制路径为 `~/.cargo/bin/cargo`）；如需回归宿主，请按 `docs/rust-baseline.md` 与 `docs/rust-candidate-launcher.md` 的隔离命令执行。

## 六、边界与未做

- **未接工作区文件层**：候选 `pi-worker` 本来就不加载 `AGENTS.md`/`CLAUDE.md`；P2 只新增 harness 层，没有扩大候选的提示词来源。项目层文件内容若要进入候选 system 消息，须另立一项，并同样禁止覆盖 harness 层。
- **未改 `pi-worker.mjs:159`**：Agent 个人 role prompt 仍作为 user 消息插入，不在 system 消息内，未纳入本次改动。
- **未改现役 Node**：`src/application/**`、`src/infrastructure/**`、`src/domain/**`、`src/interfaces/**` 零改动。
- 组织者若要求「多段独立 system 消息」，需要在冻结内核之外改渲染路径（`agent.mjs:85` 只接受单个 `systemPrompt`），本次未做。
