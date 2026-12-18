# TeamHarness Web

TeamHarness 的 Next.js 工作台。生产构建导出静态页面到 `src/interfaces/web/out/`，由 TeamHarness 本机 HTTP 接口提供页面和 API。

在工程根目录构建：

```sh
pnpm --dir src/interfaces/web build
```

前端源码从 `app/page.tsx` 进入。Trace 协议定义在 [contracts/trace.schema.json](../../../contracts/trace.schema.json)，对应类型生成到 `lib/trace-protocol.generated.ts`。在工程根目录运行：

```sh
node scripts/generate-trace-types.mjs
node scripts/generate-trace-types.mjs --check
```

主对话与 Agent 视角共用 `components/harness/chat-stream.tsx` 的消息行。右侧的目标、问题、事件流和 Agents 位于 `work-trace.tsx`；HTTP 客户端见 `lib/harness-api.ts`。运行 `node --test tests/v9-goal-web.test.mjs` 检查交互和渲染。

正式发布见[项目入口](../../../README.md)，独立测试见[实战验收批次](../../../docs/acceptance-campaign.md)。
