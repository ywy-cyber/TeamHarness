# 历史：TeamHarness Rust 迁移路线

状态：T0001-G30 路线提案，依据当前磁盘源码静态核对。不是部署授权或 Rust 等价性结论。当前 Node 实现是行为裁判；历史 README、旧报告或黑板题名与源码不一致时，以当前源码和新采集的离线基线为准。G27–29 是独立的角色文件执行器工作，当前原型未接生产调用；本路线不改其接口、文件和排期，也不以它们通过作为纯领域切片的前置条件。

## 顺序与退出条件

| 阶段 | 范围及顺序 | 退出条件／允许的交通 |
|---|---|---|
| R0：固定基线 | 记录源码版本或文件摘要；用现有 Node CLI 在隔离库跑全量，保存结构化响应、错误、事件顺序和数据库语义快照。快照只用合成数据，涵盖当前及旧版格式。 | 独立复现基线或清楚登记已知差异；不得用旧的通过数充当当前基线。正式仍由 Node 提供。 |
| R1：第一个纯切片 | 移植 `src/application/commands.mjs` 的 `parseCommand`，仅输入→结构化解析结果或错误。Rust 类型化结果在差分出口转换为 Node 契约；先不接 CLI/HTTP。 | 共同 fixture 逐例对比，覆盖下节；不依赖 Pi、SQLite、G27–29 或网络。Node 不替换。 |
| R2：领域规则 | 先分离 `src/domain/tasks.mjs`、`src/domain/team.mjs` 中依赖 store 的壳与纯判定，再移植任务状态、依赖和版本规则，以及 Team 的提案、决策、后继与验收规则。V2 账本规则也先以值和命令结果建模，勿把旧 Team 提案层与 V2 任务/事项合并。 | 对同一事件序列比较允许/拒绝、状态及后继；无权限时不产生写意图。仍是离线。 |
| R3：存储与事务 | 先兼容 `Store`、会话库和 trace，再移植账本、命令回执、代次和派发。先读副本再写副本。把跨表原子边界放在同一 Rust 事务内，不能拆成两个进程各自提交。 | 通过旧库读取、双连接竞争、事务失败注入、退出重开与回退读写演练。正式库不参与，禁止并行写。 |
| R4：Team 编排与 Runtime | R3 后接入调度、等待定时器、运行取消、游标及工具提交；先用注入执行器，再接 Pi。Rust 管理会话编排时可保留一个受控 Node/Pi worker，明确输入、事件、授权工具请求、取消及通道退出契约。`piAgentKernel.execute` 是行为参照，不预设 Rust 重写 Pi。 | 确定性屏障、迟到提交、等待、消息隔离、进程退出与故障返回全部过门。实验只走独立进程和隔离库，不回放写入或模型请求到正式服务。 |
| R5：接口与候选包 | 在 R3/R4 上接 CLI、HTTP、静态前端契约，兼容现役及历史入口；可与 R4 并行准备契约 fixture，但不可先接正式流量。角色文件边界若要随候选启用，须另经 G27–29 及生产集成验收；否则维持现行关闭策略。 | 同一请求和只读浏览器脚本对独立候选核对；验证启动器识别、单实例、旧库指向及冷启动。只读影子只能基于静态副本或不执行写入/模型的合成请求。 |
| R6：正式切换，再退役 | 下文两道门。 | 不以二进制能启动、测试全绿或迁了文件作为单独的放行条件。 |

### 首切片交付口径

以 `parseCommand` 和 `tests/v2.mjs` 的 V9 原语用例为起点。记录返回字段（包括 `raw`、空数组、`null` 与缺字段的区别）、`command` 错误码及用户可见用法。增补大小写、尾部去重和稳定顺序、正文 `@`、现有中文字符范围、空白/换行、`--task` 两种形式、空分段、默认验收、48 个 JS UTF-16 code unit 截断边界及非法输入。不要用 Rust 的 Unicode 标量计数或不同空白规则悄悄重定义语法。保留 `/help`、`/list_agent`、`/stop` 的解析，但不在此切片执行；不迁前端本地 `/permission(s)`、普通聊天点名、成员校验、授权、派发、SQLite 或 `newTaskFingerprint`。输出对比只归一化表示，不抹平缺字段、顺序或错误语义。可独立提交 Rust 库、共同 fixture 和差分报告，不做 Node 集成或切流。

## 行为保持与验收矩阵

以下测试名为现有 Node 基线的入口或文件，不表示未来 Rust 已覆盖。新增差分/故障测试尚未实现。统一 Node 入口为 `node src/interfaces/cli/main.mjs accept --stage all`；阶段专项以 `tests/accept.mjs` 的实际注册为准，根句柄原型按各自 README 离线验收。

| 边界｜源码锚点 | 必须保持 | 必须给出的证据 |
|---|---|---|
| 领域与原语｜`src/application/commands.mjs`、`new-task-command.mjs`、`src/domain/{tasks,team}.mjs`、`src/infrastructure/ledger.mjs` | 保留用户授权、一次性消费、成员校验、事项/任务结项解耦、查询命令无运行副作用；保留旧任务/提案/复核、依赖与版本失效逻辑。 | `tests/{v2,user-decisions,coordination,integration,command-idempotency}.mjs`；同键同输入回执不重复写入，同键不同输入冲突，旧回执可读，注入提交故障全回滚。 |
| 用户聊天及编排｜`src/application/team-service.mjs` 的 `chat/stop/drain/run/recoverDispatch`、`src/application/run-generation.mjs`、`src/infrastructure/sqlite-dispatch.mjs` | 普通聊天不无条件推进代次：事务内写 roster 快照、用户广播及每成员意图，非点名忙碌成员不中断；定向点名停止对应成员，覆盖全员才走会话硬停止，`/stop` 保持会话级隔离。保持并行、同 Agent 认领约束、等待与过期、游标去重、崩溃未知状态不盲重放。 | `tests/{session-broadcast,cancel-generation,dispatch-recovery,conversations,v2}.mjs`；双连接及屏障证明整队落盘后可回执、首个模型完成前其它就绪成员开跑；覆盖忙成员在轮中或下一轮收件、部分/全员打断、代次失效、等待过期、已认领进程退出。 |
| 消息与可见性｜`src/application/{team-runtime,ledger-tools,team-service}.mjs`、`src/infrastructure/ledger.mjs` | 以当前显式 `broadcast_to_team` 的 audience 及聊天/后台权限为准，不沿用早期裸 final 自动发布语义。保留旧用户可见历史、队友诊断过滤、私信收件人边界、发送者排除、`stream.seq` 合并及同轮停止不发布正文。 | `tests/{session-broadcast,v2,conversations}.mjs`；旧、新轨迹对照，覆盖 user/team audience、等待/后台、同毫秒混合顺序、peer/self/user 三种视角及私信正文不进共享搜索。 |
| Runtime 与 Pi/provider｜`src/application/{runtime,agent,team-runtime}.mjs`、`src/infrastructure/{pi,provider,config,trace}.mjs` | Pi 1.7.0 的 prompt/下一轮预装、事件、终止与工具错误边界；保留 runcancel 与实际停止的区别，副作用未知须核对；区分 provider 错误、协议错误、截断和现有有限重试；保留工具名编码、角色渲染、权限交集、脱敏及因果轨迹。 | `tests/{provider,trace,recovery,boundaries,execution,protocol-diagnostics}.mjs` 加 P1；用注入传输、合成错误和明确终止回执比对。真实模型/付费验证另行授权，不纳入离线声明。 |
| 持久化｜`src/infrastructure/{store,ledger,trace,sqlite-command-receipts,sqlite-run-generation,sqlite-dispatch,maintenance}.mjs`、`src/application/conversations.mjs` | 正式主库仍为 `backend/data/harness.sqlite`，会话目录由主库路径派生；保留主库/逐会话隔离、实体 ID、stream 序号与游标、旧记录与 FTS 搜索行为、WAL/锁竞争及嵌套事务语义。 | 在隔离的旧版样本与新鲜 SQLite 上比较读写/排序/索引重建、历史并置、错误回滚、双连接争用和重开。逐库核对会话数量、历史摘要、代次、回执和队列；不能用只比较表数替代。 |
| 成员设置与文件边界｜`src/application/{agent-library,team-service,runtime}.mjs`、`src/infrastructure/{config,project-instructions,tools}.mjs`、`src/prototypes/root-markdown*/README.md` | 保留全局 Agent 版本与会话角色绑定、预设权限上界、固定通道/控制原语及默认拒绝。G27–29 不把路径或授权交给模型，不引入降级读路径；生产接入另设验收门，原型测试不证明生产授权。 | 现有 V8/V9 和会话配置用例；如接入，另验明确授权、预设收紧、撤销/代次变化、失联关闭及并发读后最终授权复核。未获独立验收，不启用。 |
| CLI/HTTP/工作台｜`src/interfaces/{cli/main,http/server}.mjs`、`src/application/{api,conversations}.mjs`、`src/interfaces/web/`、`doc_project_startup/projects.json` | 保持 CLI 参数、JSON/退出码、HTTP 状态与错误体、默认及保存会话、V2 与兼容 API、trace 查询分页、静态页面路径和刷新历史恢复、配置与凭据仅服务端解析。已发布前端不依赖 Rust 内部结构。 | `tests/{entrypoints,control-ui,static,conversations,trace}.mjs`；新旧候选使用同一请求集比对，授权窗口中再验启动器、单实例、只读浏览器、静态资源和历史。 |

## 切流门和 Node 退役门

1. **上线前**：R0–R5 矩阵无未处置差异，独立复核签收；固定可回退 Node 包、配置和入口，演练 Rust 写过的副本能否由 Node 原址重开。若不兼容，先做可回退方案和一致备份演练，并明确回退写入如何保留或核对；无法保证新写入不丢就不开放写流量。演练覆盖主库和全部逐会话库，不通过拷单个热 `.sqlite` 文件冒充一致备份。切流不顺带迁库或换 provider。
2. **获授权后才切**：暂停用户写入，确认所有会话没有活运行/已认领工作；逐库核对 pending、等待定时触发和 needs_check。不得靠启动来探测队列，避免隐式恢复触发模型。经正式 launcher 按 README 的入口认领纪律停止旧进程，确认端口、进程与写权释放；只把生产写权交给 Rust 候选，不双写、不暂停旧进程后并行对同库启动。先做只读核对，再由负责人批准恢复用户写入。若历史、权限、冷启动或恢复不符，冻结写入、用识别新进程的映射停机并按已演练方案切回；有未知副作用先核对，不自动重放。
3. **何时移除 Node**：观察期和回退条件由负责人在切流前书面定下。稳定期内保留旧包和可演练回退；收齐会话历史、权限、运行/队列、故障恢复和接口证据，并确认 launcher、脚本、兼容 API、运维恢复无旧入口调用后，方可单独批准移除被替代的 Node 应用层。若 Pi 仍在 Node worker 或文件链仍有 Node host/transport，明确其为保留依赖；只有独立替代、等价性与回退验收完成后才移除相关实现。历史 fixture、兼容契约与用户数据不属于删除范围。

本条目只交付路线和验收口径；本轮不运行 Node/Rust 回归、不读写正式库、不启动服务、不安装依赖。待首切片领取后先执行 R0；第一条实现证据应是可复现的解析差分报告，而不是切流时间表。
