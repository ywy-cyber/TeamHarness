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

正式服务起停使用工程登记的 `project-launcher`。使用说明见 [TeamHarness README](../../../README.md)。
