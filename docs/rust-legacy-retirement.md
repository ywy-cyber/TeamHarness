# 旧 API 书面退役（P1）

> 状态：**建议稿，待老板签收**。本文只定义"旧入口不再承诺什么"，不表示任何路由已经改完，也不构成删代码、删数据或切流授权。
>
> 已定口径（老板确认）：这套体系**只有 Web 前端操控**，不需要用户配置 CLI；将来若要命令行，会建在**新 API** 上，不复活旧路由。因此旧入口**书面退役**：不逐条兼容、不复活。验收统一按 R0–R6 阶段门判，存量目标不逐条复核。
>
> 依据：`docs/rust-legacy-read-contract.md`（42 项对照 / 33 处不等价）、`docs/rust-baseline.md` §5、`docs/rust-cutover-gates.md`、`docs/rust-cli-cutover.md`；Node 行为按 `src/application/api.mjs`、`src/interfaces/http/server.mjs`、`src/interfaces/cli/main.mjs`、`src/interfaces/legacy-web/app.js` 静态核对；逐项状态见 `tmp/p1-retire/retirement-table.md`。
>
> 边界：只新增文档，不改 `src/**`、`tests/**`、`configs/**`、正式库与黑板；不启停服务、不联网、不读凭据、不执行 git；**没有重跑差分**。本文所有"候选现状"都引自既有 G158 记录，不是本轮实测。

## 0. 结论先行

1. 旧入口**整体书面退役**：42 项对照里的 33 处差异不再视为待修，统一裁定为"退役"；不逐条兼容、不复活。
2. 退役后旧路径统一返回 **HTTP 410 Gone**，正文为统一的 **`retired` 错误体**；`200 + 空体` 契约**明确作废**，不再保留。
3. 正式操控面只有 Web 前端（`src/interfaces/web`，对旧 API 零依赖）；将来用户 CLI 是新 API 的薄壳，不回到旧路由。
4. 退役只废"旧形状承诺"，**不删数据**：旧记录、旧流、历史会话照旧可读，只是不再有旧路由形状。

## 1. 口径与术语

| 术语 | 指什么 |
|---|---|
| 旧入口 | `/api/config`、`/api/ready`、`/api/tasks`、`/api/sessions`、`/api/team` 的全部方法（读 + 写）；V2 短入口 `roster`/`tasks`/`events`/`messages`（短前缀、`conversations/default`、保存会话三种作用域）；CLI `agent` 子命令；CLI `api` 的默认 `--path /api/tasks`；`src/interfaces/legacy-web/` |
| 新 API | `/api/v2/state`、`/trace`、`/view`、`/chat`、`/run`、`/stop`、`/runtime/stop`、`/conversations`、`/conversations/:id/{state,trace,chat,run,stop,view,permission,agents/:agent/{role,settings}}`、`/agent-library` |
| 退役 | 路径不再承诺旧状态码、旧字段、旧文案、旧空体；新栈对该路径统一 410。**不等于**删除实现、删除数据或改 schema |

**两个时点**，避免把"书面退役"误读成"今天就让 Node 返 410"：

- **书面退役（自签收起）**：冻结。不再新增调用方、不再修差异、不再把旧形状写进任何新文档或新测试期望。
- **运行退役（R6 切流后）**：Rust 接正式流量时，这些路径返 410；Node 现役期保持现行为，只作基线、测试 oracle 与回退，不再是对外契约。本文不改 Node 代码。

## 2. 退役范围清单

### 2.1 旧读路由（11 项，全部实测不等价）

| 路由 | 现在（Node 现役） | 差异类别 | 退役后应返回 | 影响谁 |
|---|---|---|---|---|
| `GET /api/config` | 200：脱敏 effectiveConfig + `active_profile` + `profiles`（名称/provider/model/network/tools） | 未接路由 | 410 `retired`，`replacement=null`（启动配置只由服务端文件决定） | 旧脚本/profile 选择器；新前端 0 依赖 |
| `GET /api/ready` | 200：可派发任务数组（todo、已授权、依赖已结、无资源冲突，按优先级/序号排序） | 未接路由 | 410，`replacement=/api/v2/state` | 同上 |
| `GET /api/tasks` | 200：任务数组 | 未接路由 | 410，`/api/v2/state` | 同上 |
| `GET /api/tasks/:id` | 200：任务对象（含 items/itemResults/deps/revision 等） | 未接路由 | 410，`/api/v2/state` | 同上 |
| `GET /api/tasks/:id`（不存在） | 404 `{error:"not_found",message:"任务不存在"}` | 错误体（同 404、文案不同） | 410（不再区分"存在/不存在"） | 同上 |
| `GET /api/sessions` | 200：全部 session 视图数组 | 未接路由 | 410，`/api/v2/conversations` + `/api/v2/state` | 同上 |
| `GET /api/sessions/:id` | 200：会话视图（messages/status/pendingTools 等） | 未接路由 | 410，`/api/v2/conversations/:id/state` | 同上 |
| `GET /api/sessions/:id`（不存在） | 404 `{error:"not_found",message:"会话不存在"}` | 错误体 | 410 | 同上 |
| `GET /api/team/:id` | 200：team + `routing` + `executable` | 未接路由（`routing`/`executable` 无新 API 等价字段） | 410，`/api/v2/state` | 同上 |
| `GET /api/team/:id`（不存在） | 404 `{error:"not_found",message:"交互不存在"}` | 错误体 | 410 | 同上 |
| `GET /api/team`（无 id） | 404 `{error:"not_found",message:"未实现的API方法或路径"}` | 错误体 | 410 | 同上 |

要点：11 项**全部**不再作为兼容目标。其中 4 项是"同为 404、文案不同"，退役后连 404 也不再承诺；`/api/team/:id` 的 `routing`/`executable` 属于"旧字段无新 API 等价"，其信息由 `/api/v2/state` 的团队视图与新前端交互替代。

### 2.2 旧写路由（19 项，未入只读门，静态核对）

这 19 条**不在** 42 项只读对照内，本文的"候选未接"来自源码静态核对与既有 R5 记录（冻结运行 handler 未接旧前缀），**不是差分实测**。退役处置与读路由一致：410。

| 路由 | 现在（Node 现役） | 差异类别 | 退役后 | 影响谁 |
|---|---|---|---|---|
| `POST /api/config` | 只收 `{"profile":"启动文件已有名称"}`，持久化 `active-profile`，影响新会话/新执行 | 候选未接（未实测） | 410 | 旧 profile 切换脚本 |
| `POST /api/tasks` | 建任务并校验 | 候选未接 | 410；替代 `/api/v2/chat` 的 `/new_task` | 测试、旧脚本 |
| `PATCH /api/tasks/:id` | 改 priority/owner 等；仅 todo/paused/blocked；范围变化拒绝 | 候选未接 | 410；走新 API 原语/新契约 | 同上 |
| `DELETE /api/tasks/:id` | `control('delete')` | 候选未接 | 410 | 同上 |
| `POST /api/tasks/:id/run` | 单 Agent 执行；并发上限；Team 条目须先同意 | 候选未接 | 410；替代 `/api/v2/run` | 同上 |
| `POST /api/tasks/:id/discuss` | 两 Agent 临时角色讨论（actor/peer 不同、并发上限、prompt 必填） | 候选未接，且无新 API 等价 | 410；旧 Team 流程，已由 V2 群聊 `@` 取代 | 旧 Team 调用方 |
| `POST /api/tasks/:id/submit` | 提交结果与证据 | 候选未接 | 410；替代 `/satisfy_task` | 旧脚本 |
| `POST /api/tasks/:id/accept` | 整任务验收 | 候选未接 | 410 | 旧脚本 |
| `POST /api/tasks/:id/control` | pause/resume/cancel + 运行时控制 | 候选未接 | 410；硬停止走 `/api/v2/stop` | 旧脚本 |
| `POST /api/tasks/:id/items/:itemId/accept` | 逐项验收 | 候选未接 | 410 | 旧 Team 流程 |
| `POST /api/tasks/:id/items/:itemId/rework` | 逐项返工 | 候选未接 | 410 | 旧 Team 流程 |
| `POST /api/sessions` | 建 Runtime 会话（profile/allowed_tools/instructions，MEMORY 需确认），返回会话视图 | 候选未接 | 410；替代 `/api/v2/conversations/default` | CLI `agent` 同源、旧脚本 |
| `POST /api/sessions/:id/prompt` | 在会话执行 prompt，受并发上限 | 候选未接 | 410；替代 `/api/v2/chat` | 同上 |
| `POST /api/sessions/:id/control` | 取消等控制 | 候选未接 | 410；替代 `/api/v2/stop` | 同上 |
| `POST /api/sessions/:id/reconcile` | 用证据对账恢复 | 候选未接，无新 API 等价 | 410；恢复走 R6 运维流程，不做 HTTP 对账 | 运维 |
| `POST /api/team/open` | 建立 A/B 互审交互 | 候选未接 | 410 | 旧 Team 调用方 |
| `POST /api/team/:id/reply` | 提交互审应答 | 候选未接 | 410 | 旧 Team 调用方 |
| `POST /api/team/:id/decisions` | 用户裁决 | 候选未接 | 410；替代 `/api/v2/chat` | 旧 Team 调用方 |
| `POST /api/team/:id/chat` | 用户向 Team 发言 | 候选未接 | 410；替代 `/api/v2/chat` | 旧 Team 调用方 |

要点：这些写路由是"旧 Team / 旧会话编排"的入口，不是 Web 工作台的入口。退役后不保留任何同库 Node 后门；旧任务、旧会话的**执行**不再经 HTTP 触发，历史数据只读。

### 2.3 V2 短入口（22 项差异，含 3 项空体）

28 项 V2 短入口对照分布在三种作用域；22 项不等价，6 项 scoped 缺记录恰好相等。

| 作用域 | 路径形状 | 对照项 | 差异 | 说明 |
|---|---|---:|---:|---|
| 短前缀（默认会话） | `/api/v2/{roster,tasks,events,messages}` 及 `tasks/:id`、`messages/:id` | 9 | 9 | 含 3 项缺记录 **200 空体** |
| 显式默认 | `/api/v2/conversations/default/{同上}` | 9 | 6 | 3 项缺记录 404 恰好相等 |
| 保存会话 | `/api/v2/conversations/:id/{同上}` + `events/:id` | 10 | 7 | 3 项缺记录 404 恰好相等 |

**空体契约作废**（3 项，逐条见登记表 #15/#17/#19）：

| 路由 | 现在（Node） | 差异类别 | 退役后 |
|---|---|---|---|
| `GET /api/v2/tasks/:missing` | **HTTP 200 + 空体**；CLI 打印 `undefined` | 空体 | 410 `retired`；任何情况不得再出现 200 空体 |
| `GET /api/v2/events/:missing` | 同上 | 空体 | 410 |
| `GET /api/v2/messages/:missing` | 同上 | 空体 | 410 |

为什么连路由一起退役、而不是只把空体改成 404：

- 新前端对 `roster`/`tasks`/`events`/`messages` **零调用**；这些能力已由 `/api/v2/state`（成员、任务、事项、消息、流）与 `/api/v2/view`（检索）覆盖。
- 若只把空体改 404，仍要承诺 19 项字段级兼容，与"不逐条兼容"冲突；保留路径就等于保留旧契约的入口。
- 6 项 scoped 404"恰好相等"不能作为"路由已接"的证据；一律退役后，这个巧合也不再被误读。

### 2.4 33 处差异归类

| 类别 | 条数 | 构成 | 处置 |
|---|---:|---|---|
| 未接路由（Node 200 有体 / 候选 404） | 26 | 旧表层 7（config、ready、tasks、tasks/:id、sessions、sessions/:id、team/:id）+ V2 短入口 19 | 退役，410 |
| 错误体（同为 404、文案不同） | 4 | 旧表层 4（tasks/sessions/team 缺记录、`/api/team` 无 id） | 退役，410；不再对齐 Node 文案 |
| 空体（Node 200 空体 / 候选 404） | 3 | V2 短入口缺记录 tasks/events/messages | 退役，410；`200+空体` 契约作废 |
| **合计** | **33** | | |

两个"第二观察面"不另计条数：CLI 不传 `--path` 默认 `/api/tasks`（对应第 1 类）；CLI 打印 `undefined`（对应第 3 类）。另有 3 项正对照（会话目录/默认/保存元数据）完整相等，**保留**，不属退役；6 项 scoped 404 相等同样退役，不作为已接路由证据。

影响面盘点：

- 新前端 `src/interfaces/web`：对旧 API 零依赖（grep 无命中）。
- `legacy-web`：实际调用 `v2/state|run|chat|view|stop`，全在新 API 面；它不在现役服务静态根内（见 §5）。
- CLI：`agent` 子命令、`api` 默认 `/api/tasks` 是仅剩的旧入口调用。
- Node 测试：大量内部用例直接 dispatch 旧路由，作行为 oracle；退役**不删 Node 实现**，测试不受影响，但不得把"Node 测试绿"当成新栈旧路由可用。
- 仓外调用方：仓内 grep 零命中；仓外未知，按"先清查再切"处理（R6 空队列/写权暂停流程）。

## 3. 退役后的统一契约

### 3.1 状态码：410 Gone

| 候选 | 为什么不选 |
|---|---|
| 404 | 与"路径写错"和 V2 scoped 缺记录混在一起，无法区分"曾存在、已退役"；也会让"同 404 文案不同"永远说不清 |
| 400 | 与现役业务错误、Rust 默认映射（非 not_found 一律 400）撞车，把契约问题说成客户端错误 |
| 405 | 只表达方法不允许；实际是整个路径退役，同路径任何方法都不再服务 |
| 501 / 503 | 暗示"将来会有/暂时不可用"，与"不复活"矛盾，还会招致重试 |
| **410** | RFC 9110 §15.5.11：目标资源曾存在、已被故意移除、且很可能永久；客户端不应重试；与未接路由的 404 可区分 |

结论：**410 + `retired` 错误码**，两者一起用。`retired` 让机器可辨识，410 让 HTTP 层语义正确。

### 3.2 统一 `retired` 错误体

```http
HTTP/1.1 410 Gone
Content-Type: application/json; charset=utf-8
Cache-Control: no-store
X-Content-Type-Options: nosniff
Content-Length: <n>
Connection: close
```

```json
{
  "error": "retired",
  "message": "旧入口已退役：GET /api/config。请改用 Web 前端或新 API（无替代路径）。",
  "replacement": null
}
```

固定规则：

1. **所有退役路径、所有方法**都返 410；不因 id 是否存在、请求体是否合法而变。
2. 字段固定三个，顺序固定 `error → message → replacement`；不追加调试字段，不返回 HTML/纯文本。
3. `message` 为中文单句，含方法与路径，不泄内部路径、凭据或数据库名。
4. `replacement` 为字符串或 `null`；`null` 表示该能力只由 Web 前端提供。建议取值：

| 退役族 | `replacement` |
|---|---|
| `config` | `null`（启动配置只由服务端文件决定） |
| `ready`、`tasks*`、`team*` | `/api/v2/state` |
| `sessions*` | `/api/v2/conversations` + `/api/v2/state` |
| V2 短入口 `roster/tasks/events/messages` | `/api/v2/state`（检索用 `/api/v2/view`） |

5. **不重定向**（不用 301/302），避免把旧调用悄悄导去新 API、掩盖调用方未迁移的事实。
6. 同一路径的 410 正文**逐字节稳定**，便于阶段门比对；不因时间、会话、配置变化。

### 3.3 空体契约作废

- 自本文件签收起，**任何路径不得返回 `HTTP 200` + 空 body**；`Content-Length: 0` 的 2xx 一律判错。
- CLI 不得再把空响应当成功、不得打印 `undefined`；空体视为协议错误，非零退出。
- 保留面（新 API）里"查不到记录"仍用 404 `{error:"not_found",message:"<中文>"}`，文案由新 API 自定，不再对齐 Node。
- 退役面里"查不到记录"与"记录存在"都是 410，不再区分——区分只存在于新 API。
- 已登记的 3 项 Node 空体行为是**废弃行为**：任何实现复刻它，阶段门直接判不通过。

### 3.4 实现要求与现状差距

- 现役 Rust 候选错误映射只有 `not_found → 404`、其余 → 400。**必须新增 `retired → 410`**，否则 `retired` 会落到 400。这是阶段门核验项，不是实现细节。
- 候选 HTTP 为单连接、仅 `Content-Length`、无 keep-alive/chunked。410 正文是小段静态 JSON，必须带准确 `Content-Length`、不依赖 chunked；连接关闭即可。
- 只有**登记在案的退役路径**返 410；未知路径仍返 404 `not_found`，不得"一刀切全 410"。
- Node 现役期不改行为：410 在 Rust 接正式流量时生效；不得用 Node 现状冒充已退役。

### 3.5 不适用范围

- 3 项正对照（`/api/v2/conversations`、`/conversations/default`、`/conversations/:id`）**保留**，继续按新 API 契约验收。
- 6 项 scoped 404 相等项随短入口一起退役；其"相等"不再作为任何"已接路由"证据。
- 静态页面、`/api/v2/state|trace|view|chat|run|stop|permission|agent-library` 不受影响。
- 旧写入的数据、旧库文件、历史流不在契约变更范围（见 §6）。

## 4. CLI 面

### 4.1 `agent` 子命令：退役

现状（`src/interfaces/cli/main.mjs`）：`agent` 直接构造 Node Runtime、执行 `--prompt`、`SIGINT` 触发 cancel，不经过服务与唯一运行宿主，直接打开 Store 写库。

风险：同库第二写者、绕过 admission/宿主、无 HTTP 错误体与退出码保证；与"单写者"（G-09）直接冲突。

退役处理（建议）：

- 立即**硬退役**，不设"再警告一版"：当前没有用户 CLI 依赖，只有 Web 操控，保留只会继续制造第二写者。
- 行为：解析到 `agent` 后**不打开 Store、不构造 Runtime**，直接向 stderr 输出 `{"error":"retired","message":"agent 子命令已退役；请改用 Web 前端或新 API 客户端。"}`，退出码 1。
- 替换：没有 CLI 等价物；将来 CLI 用 `/api/v2/chat` + `/api/v2/stop`（见 §4.3）。

### 4.2 `api` 默认 `--path /api/tasks`：去掉默认

现状：`api` 是进程内 Node `Store` + 应用，不是 HTTP 客户端；`GET` 会初始化库；`--db/--file/--profile` 直接落本地。`HARNESS_RUNTIME_MODE=rust-http` 时才是真客户端（不打开 Store、不回退）。

退役处理（建议）：

- **删掉默认 `/api/tasks`**：`--path` 改为必填；缺省时报用法错误（`{"error":"usage","message":"api 需要显式 --path"}`，退出码 1），不要静默落到退役路径。
- `api` 的定位收窄为"新 API 诊断客户端"：仅在 `HARNESS_RUNTIME_MODE=rust-http` 下作为文档化用法；Node 进程内模式只留给基线与经批准的回退，不再写成用户入口。
- `--path` 命中退役前缀时，原样透传 410 正文并退出 1（让调用方看到退役，而不是被客户端改写）。
- 保留 `--method/--body/--input` 与 JSON/退出码语义；`rust-http` 下继续拒绝 `--db/--file/--profile`。

### 4.3 将来用户 CLI 的形态（只描述，不实现）

定位：**新 API 的薄壳**。只做参数解析、一次请求、输出格式化；不 import `src/application`、不开 SQLite、不起 Pi、不碰旧路由。

传输抽象：

- 统一 `request(method, path, body) -> {status, body}`；默认 loopback HTTP（`127.0.0.1:<port>`，地址由 launcher/配置提供）。
- 将来可换 UDS 或 stdio JSON 帧，命令面不变；"传输无关"指这一层可替换，不是指 CLI 可直接读库。
- 回环地址不是进程认证；写请求不自动重试；未收到完整响应时先核对是否已提交。

命令面（建议命名，非实现）：

| 命令 | 调用 |
|---|---|
| `th status` | `GET /api/v2/state` |
| `th conv ls` / `th conv new` | `GET|POST /api/v2/conversations` |
| `th say --text` | `POST /api/v2/conversations/:id/chat` |
| `th task new --text` | 同上，正文走 `/new_task` 原语 |
| `th task done T-xxxx --evidence` | 同上，正文走 `/satisfy_task` |
| `th event new` / `th agent add|rm|ls` | 同上，走 `/event`、`/add_agent|/remove_agent|/list_agent` |
| `th stop` | `POST /api/v2/conversations/:id/stop` |
| `th trace [--after]` | `GET /api/v2/conversations/:id/trace` |
| `th search --query` | `POST /api/v2/conversations/:id/view` |
| `th perm read-only` | `PATCH /api/v2/conversations/:id/permission` |

输出与退出码：0 成功；1 业务错误（原样 `{error,message}`）；2 用法错误；3 传输/协议错误（含空体、截断）。成功默认人类可读，`--json` 输出原样 JSON。

红线：不调用 410 面；不复活 `agent`；不读 `/api/config`；不直接读库；不把旧路由包一层"兼容"。

### 4.4 过渡期

- 不再新增任何 `agent` / `api --path`（旧路由）调用方；现有脚本要么迁到 `rust-http` + 新 API，要么下线。
- Node CLI 测试与基线命令保留，但只用于 Node oracle 与回退，不作为新栈验收路径。

## 5. legacy-web 的处置

事实：

- 目录 `src/interfaces/legacy-web/{index.html,app.js,style.css}`；现役 `server.mjs` 的静态根是 `src/interfaces/web/out`，**legacy-web 不在服务面**。
- `app.js` 的实际调用是 `v2/state`、`v2/run`、`v2/chat`、`v2/view`、`v2/stop`，全部在新 API 面，没有调用退役路由。
- `tests/routing.mjs` 的 P7 用例读取 `index.html`/`app.js` 断言 DOM 与调用。

**建议：标为历史只读（archive），不移除入口、不删代码。**

理由：

1. **入口本就不存在**：它不在静态根内，没有被任何路由服务；"移除入口"没有对象，标为历史即可。
2. **不构成旧入口调用方**：实际调用全在新 API 面；它不阻塞退役，也不需要在退役清单里"兼容"。
3. **删除有连带成本**：P7 测试直接读这两个文件，删除要同步改测试；这超出 P1 边界（`tests/**` 禁改），且没有功能收益。
4. **保留成本为零、参考价值在**：作为旧 UI 行为与历史交互的只读参照；明确标注后可避免后来人误把它当第二前端。

"标为历史只读"的具体含义：README 目录表与本文标注"历史只读、不在服务面、不作为兼容承诺"；不再加功能、不再修样式、不再为它补 API。若将来要清理，单独审批，先改/删 P7 断言，再删目录——不并入本次退役。

## 6. 退役不等于删除数据

| 数据 | 位置 | 退役后 |
|---|---|---|
| 旧任务 `task:*` | 主库 | 保留；经 `/api/v2/state` 以新形状可读 |
| 旧 Runtime 会话 `session:*` | 主库 | 保留；旧完整视图无新 API 等价，见下"缺口" |
| 旧 Team `team:*` | 主库 | 保留；旧完整视图无新 API 等价 |
| `active-profile` | 主库 | 保留；只由启动文件/新 API 决定，不再经 `POST /api/config` |
| V2 账本（`ledger_*`、`stream`、FTS 索引） | 主库 | 保留；经 `state`/`view`/`trace` 可读 |
| 逐会话库 `<uuid>.sqlite` | 主库旁 `.conversations/` | 保留；经 `conversations/:id/state|trace` 可读 |
| `runtime_trace` | 主库 | 保留；经 `/api/v2/trace` 游标可读 |

原则：

- 退役只作用于 **HTTP/CLI 契约**，不作用于 schema、文件、记录；**不迁移、不重写、不清理**。R6 也不顺带迁库。
- 回退演练仍要求 Node 能在原路径打开并读写（R3/R6 的硬条件不变）。
- 旧形状"不可读"的是**路由承诺**，不是数据本身；数据仍可由 Node 现役期、`maintenance cutover-audit`、只读 SQL 读取。
- **已确认缺口**：旧 `session:*` 的完整消息/状态视图、旧 `team:*` 的提案/裁决视图，退役后没有新 API 等价入口。历史数据仍在，但只能经 Node 过渡期或运维只读查看。若将来需要用户可见的历史回看，应**新建只读查询路由（新契约）**，不复用旧路径。

## 7. 未确认与待补

1. **V2 短入口整体 410 是建议**：若老板要求保留"列表"能力，应新建路由、新契约，不复用旧路径；当前按 §2.3 的 410 提案，需签收。
2. 19 条旧写路由**未跑差分**（不在 42 项只读门内），"候选未接"来自静态核对与既有 R5 记录，不是实测。
3. 旧 `session:*` / `team:*` 完整视图的新 API 读路径**未定**（§6 缺口）。
4. Rust 侧 410 映射、`Content-Length`、正文逐字节稳定性**未实现、未实测**；本文只提要求。
5. 6 项 scoped 404"恰好相等"仅见 G158 记录，未复跑。
6. legacy-web 是否被仓外以文件方式直接引用，未做全盘搜索（仅仓内 grep）。

## 8. 签收

| 签收项 | 签收人 | 日期 | 备注 |
|---|---|---|---|
| 本退役口径（建议稿） | 老板 | 待签 | 含 410 + `retired` 契约、V2 短入口一并退役 |
| 33 项退役登记 | 独立复核人 | 待签 | 逐项表 `tmp/p1-retire/retirement-table.md` |
| 410 契约实现与门核验 | R5 独立复核人 | 待签 | 错误体文案、空体作废、410-not-400 |

## 9. 实现状态与实测（P1 代码部分）

> 追加于 2026-12-10。本节只记**已实测**的 Rust 候选 HTTP 层实现；§1–§8 的书面口径不变。§7 第 4 条（"Rust 侧 410 映射未实现、未实测"）自此关闭，原文保留作历史。

### 9.1 映射落点

| 位置 | 作用 |
|---|---|
| `src/prototypes/r5-sealed-api/src/http.rs::retired()` | 退役路由表：`Some(None)`＝退役无替代；`Some(Some(path))`＝退役有新入口；`None`＝未登记 |
| `http.rs::handle()` | Host/Origin 校验之后、`Content-Length`/请求体解析之前拦截；命中直接 410，不调用业务 `apply` |
| `http.rs::retired_response()` | 生成 410 固定正文与响应头 |
| `http.rs::retired_body()` | 固定键序 `error → message → replacement` |
| `http.rs::request_path()` | 去查询串与末尾斜杠，保证同一路径正文稳定 |
| `http.rs::api_response()` | 兜底把 `retired` 错误码映射为 410，不落 400 |
| `http.rs::response()` | 状态行新增 `410 => "Gone"` |

正文模板：

`旧入口已退役：{METHOD} {PATH}。请改用 Web 前端或新 API（{REPLACEMENT 或 无替代路径}）。`

- `METHOD` 强制大写；`PATH` 为去查询串、去末尾斜杠后的请求路径。
- 固定键序：`error` → `message` → `replacement`；`replacement` 为字符串或 `null`。
- 响应头：`Content-Type: application/json; charset=utf-8`、准确 `Content-Length`、`Connection: close`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；不重定向、不用 chunked。

替代入口：

| 退役路径 | `replacement` |
|---|---|
| `/api/config` | `null` |
| `/api/ready`、`/api/tasks`、`/api/tasks/:id`、`/api/team`、`/api/team/:id` | `/api/v2/state` |
| `/api/tasks/:id/run` | `/api/v2/run` |
| `/api/tasks/:id/control` | `/api/v2/stop` |
| `/api/tasks/:id/{discuss,submit,accept}`、`/api/tasks/:id/items/:itemId/{accept,rework}` | `/api/v2/chat` |
| `/api/sessions` | `/api/v2/conversations` |
| `/api/sessions/:id` | `/api/v2/conversations/:id/state` |
| `/api/sessions/:id/prompt` | `/api/v2/conversations/:id/chat` |
| `/api/sessions/:id/control` | `/api/v2/conversations/:id/stop` |
| `/api/sessions/:id/reconcile`、`/api/team/open`、`/api/team/:id/reply` | `null` |
| `/api/team/:id/{decisions,chat}` | `/api/v2/chat` |
| V2 短入口（`roster`/`tasks`/`events`/`messages` 及其 `:id`；`conversations/default` 与保存会话作用域） | `/api/v2/state` |

### 9.2 覆盖与未覆盖

- 覆盖 `tmp/p1-retire/retirement-table.md` 的 **33 项**（旧表层 11 + V2 短入口 22）与本文 §2.2 的 **19 条旧写路由**，合计 **52 条登记入口**，归并为 **36 个路径形状**；清单内无漏项。
- 按形状覆盖会额外命中 1 条矩阵未列组合 `/api/v2/conversations/default/events/:id`，同为短入口退役，判 410。
- **未纳入**：`/api/chat`。文档清单与 Node 路由都没有该路径（Node 只有 `/api/v2/chat`，是保留的新入口；见 `src/application/api.mjs`），按"以文档清单为准 / 未知路径仍 404"保持 404。若确认要退役，补一行表项即可。
- 未登记嵌套形状仍 404（例：`/api/tasks/T-0001/unknown`、`/api/sessions/:id/unknown`、`/api/team/:id/unknown`、`/api/v2/roster/x`、`/api/v2/tasks/:id/extra`）。
- 未退役的新路径照旧分发：`/api/v2/state`、`/api/v2/conversations`、`/api/v2/conversations/default`、`/conversations/:id/{state,trace,chat,permission}`、`/api/v2/{trace,view,chat,run,stop,agent-library}` 等。

### 9.3 实测

构建：

```
CARGO_TARGET_DIR=$PWD/tmp/p1-target ~/.cargo/bin/cargo build --offline --locked \
  --manifest-path src/prototypes/r5-sealed-api/Cargo.toml
# Finished `dev` profile [unoptimized + debuginfo] target(s) in 2.93s
```

单测/契约测试（`http.rs` 内 `#[cfg(test)]`，真实 TCP 回环随机端口）：

```
CARGO_TARGET_DIR=$PWD/tmp/p1-target ~/.cargo/bin/cargo test --offline --locked \
  --manifest-path src/prototypes/r5-sealed-api/Cargo.toml -- --nocapture --test-threads=1
# 6 passed; 0 failed
```

覆盖：退役表全量、410 正文逐字节、查询串/末尾斜杠/方法大小写、404 不吞、200 回归、`retired` 错误码不落 400。

现役结构回归：

```
PATH="$HOME/.cargo/bin:$PATH" node tests/r5-rust-sealed-http.mjs
# 12/12 frozen GET, JSON and static fixture responses plus read-only/origin guards over loopback
```

真实候选二进制随机端口（`127.0.0.1:57567`，自起自停；未碰 59431）：

| 请求 | 状态 | body 摘要 |
|---|---:|---|
| `GET /api/tasks` | 410 | 152 B，`retired`，`replacement=/api/v2/state` |
| `GET /api/tasks?limit=2&after=0` | 410 | 152 B，与无查询串逐字节相同 |
| `GET /api/config` | 410 | 144 B，`replacement=null` |
| `POST /api/sessions`（body `{}`） | 410 | 172 B |
| `POST /api/tasks/T-0001/discuss`（body 非法 `{`） | 410 | 166 B；证明请求体合法性不影响 410 |
| `GET /api/v2/state` | 200 | 1379 B，真实状态 |
| `GET /api/v2/conversations` | 200 | 513 B |
| `GET /api/v2/conversations/default/state` | 200 | 1379 B |
| `GET /api/nope` | 404 | `{"error":"not_found",...}` |
| `GET /api/chat` | 404 | 同上（未纳入退役） |

410 响应头实测：`Content-Type: application/json; charset=utf-8`、`Content-Length` 与 body 长度一致、`Connection: close`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；无 `Location`。

### 9.4 冻结与边界

- 本轮只改 `src/prototypes/r5-sealed-api/src/http.rs` 与本节；`tests/` 无新增/修改，`web_reads.rs`、`runtime.rs`、`operations.rs`、`team-runtime-host` 未动。
- 冻结目录指纹（`src/application`、`src/infrastructure`、`src/domain`、`src/interfaces`、`configs/teamharness.json`，35,934 个文件）：

```
find ... | sort -z | xargs -0 shasum -a 256 | shasum -a 256
# 改动前：7ca40b67e4ec118da398b4ad02e9b170d2cf237a113eea6c8aa298aa33cd136f
# 改动后：7ca40b67e4ec118da398b4ad02e9b170d2cf237a113eea6c8aa298aa33cd136f
```

### 9.5 未做到/未验证

1. **59431 未重启、未实测**：现役验收台仍跑旧二进制，`GET /api/tasks` 在重启前仍是 404；按要求未动 59431。
2. **CLI 未退役**：本轮只落 HTTP 层；Rust 二进制 `api` 子命令仍可读 `/api/tasks`（`tests/r5-legacy-tasks-sealed.test.mjs` 的 CLI 契约未变），§4 的 CLI 退役另做。
3. **Node 未改**：`src/**` 冻结，Node 现役行为保持原状。
4. 未跑完整 Node 测试套件，只跑了 `tests/r5-rust-sealed-http.mjs` 一条 Rust HTTP 集成回归。
5. 410 与 Node 无差分对照（Node 按设计不返 410，无法做同路径差分）。
