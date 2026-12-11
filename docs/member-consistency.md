# 成员一致性：上游删了，下游必须消失

## 1. 有效成员（唯一口径）

一个成员名有效，当且仅当满足下列任一条件：

| 条件 | 判定来源 | 说明 |
|---|---|---|
| a) config 预设 | `teamharness.*.json` 的 `agent_presets` 键 | 精确匹配 |
| b) Agent 库 | 根 catalog 的 `agent-library:<id>:<version>` 任意版本 | 新建出来、尚未绑定会话的库内 Agent 也有效 |
| c) 历史绑定 | 本会话 `agent-role:<agent>.agent_ref` 指向的版本在库中存在 | 绑定是可选项，不是有效成员的前提 |

三条都不满足的成员是**无效成员**。

旧夹具配置完全没有 `agent_presets` 时，沿用冻结的 A/B/C 口径（`A`/`B`/`C` 加库内 Agent），
避免把历史夹具全部判废；正式配置有 `agent_presets`，因此严格按上表执行。

## 2. 对账落点

实现：`src/prototypes/team-runtime-host/src/members.rs`

- `Catalog::load` / `Catalog::valid`：一次加载预设与 Agent 库，按 a/b/c 判定。
- `members::reconcile`：把 `ledger_roster` 与 `conversation-config:<session>` 中 a/b/c 都不满足的成员
  从 roster 移除、从会话配置的 `agents` 与 `workspace_prompt` 中删除，并在同一事务里写一条
  `stream(kind='system', summary='成员 X 已不在 Agent 配置中，已从本会话移除')`。
- 成员被清空时不删会话：写一条 `本会话暂无成员，请用 /add_agent 添加` 的 system 流，保留空会话。
- 调用点：
  - 宿主启动（`main.rs::serve`），先对账成员，再执行原有的配置/roster 同步；
  - `manual_run` / `/run` 派发前（`kickoff`）；
  - 所有命令入口（`new_task::admit`：`/new_task`、`/event`、`/satisfy_task`、`/add_agent`、`/remove_agent`）；
  - `chat` 控制与夹具 `dispatch` / `chat` 命令。

## 3. 派发拒绝：unknown_member

`manual_run::admit` 在 claim 之前按 a/b/c 复核成员；不满足直接返回
`unknown_member:成员 X 不在 Agent 配置或 Agent 库中`，不会 claim dispatch，因此不会进
`needs_check`。对账通常会先移除该成员；即使调用方仍点名它，也得到同一个稳定错误码。

## 4. 成员校验入口

- `/add_agent`：`member_commands::validate_members` 接受“预设 ∪ Agent 库 ∪ 历史绑定”。
- `POST /api/v2/conversations`：`create_session::record` 接受 config 预设或根 catalog 的库内 Agent id；
  库内 Agent 未绑定时仍按 b) 有效，运行时解析其最新版本。
- 新建会话不会因为成员只是“库内、未绑定”而在下一次打开时被对账删除。

## 5. 大小写规则

成员名解析（`members::resolve`）：

1. 先精确匹配预设 / 库内 id / 当前 roster；
2. 精确匹配不到时做大小写不敏感匹配；
3. 唯一命中则使用规范名并回显（`/add_agent @fuhua` → 实际加入 `Fuhua`）；
4. 多个大小写变体同时存在则拒绝 `agent: Agent 名称大小写不唯一: <输入>`，不做静默择一。

chat 的 `@提及` 另按现有实现转小写比对 roster，因此加入 `Fuhua` 后 `@fuhua` 仍可命中。

## 6. 去掉了哪段兜底

- `src/prototypes/team-runtime-host/provider-settings.mjs`：删除了“查不到预设就回退
  `active-profile`/`active`”的 profile 选择；现在预设 → 库内记录 profile → 默认 active 作为结构基座，
  且只在成员已通过 a/b/c 校验后才允许；无效成员抛 `unknown_member`。
- `src/prototypes/team-runtime-host/run-preflight.mjs`：同一口径，saved/default 成员都不再因查不到预设
  而回退 active；无效成员在 preflight 阶段返回 `unknown_member`。

旧配置完全没有 `agent_presets` 的夹具仍保留 A/B/C 的 active 基座行为；这不是“无效成员回退”，
因为 A/B/C 在该模式下本身就是有效成员。

## 7. 回归测试

`tests/r6-member-reconciliation.test.mjs`：

1. 单失效成员：打开即移除、config 清空、system 流有说明、空会话可读；
2. `sample + A`：只剩 `sample`；
3. 无效成员 `/run`：400 `unknown_member`，`team_dispatch` 为空、无 `needs_check`；
4. 空成员会话：`state` / `/list_agent` 正常；
5. `sample` 在假 provider 下完成一轮并 `finished`；
6. 库内 Agent `Fuhua` 通过 `/add_agent @fuhua` 加入并回显规范名，重开后仍有效；
   且 `POST /api/v2/conversations` 可直接用库内 id 建会话。
