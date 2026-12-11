# JS/Rust 同会话聊天与原语顺序

G41 是离线行为探针及独立候选，不改正式入口，不切默认解析器。

## 现行边界和差异

- Node HTTP 请求回调先独立读完各自的 body，再调用 handler（`src/interfaces/http/server.mjs:72`）。因此先收到请求头、先进入回调、先点击发送都不能推出先写入。探针直接调用真实 request listener，挂住先进入的 `/help` body；稍后的普通聊天先完成 body，JS 把普通聊天先写入。没有绑定端口。
- 在两个完整输入依次进入同进程 handler 的探针里，`src/application/api.mjs:236` 将两者路由到 `TeamService`。JS 原语同步解析，普通聊天在同步事务中持久化；探针用 `/help` 和普通聊天分别按两种调用顺序进入，SQLite `stream.seq` 都与调用顺序相同。这是当前这对请求的可复现行为，不是所有操作、跨进程或网络到达顺序的 FIFO 承诺。实际可观察的持久顺序是 `src/infrastructure/ledger.mjs:761` 的提交后 `stream.seq`。
- Rust 多等一次异步解析。探针在真实 worker 已产出响应、Node 尚未收到时用文件屏障扣住首帧，再提交同会话普通聊天；聊天持久写入后才放行，`stream.seq` 明确为聊天在前、命令在后。屏障不是靠压测或定时碰运气。

## 只按会话排队的候选

`src/prototypes/chat-admission-lane/index.mjs:1` 提供有界会话 lane。候选在完整聊天请求已路由到规范会话身份、尚未开始解析时同步占位；普通聊天和原语都进入同一 lane。持久工作返回或者拒绝就释放，不等模型运行。真实 handler 探针把 `/api/v2/chat` 和 `/api/v2/conversations/default/chat` 放进同一 lane，观察到同会话没有抢跑，另一个已保存会话的普通聊天在放行前已经提交，且原语语义错误不阻塞后续请求。

若另行批准正式接入，入口应复用已解析的会话身份（包括默认别名），覆盖所有进入该会话聊天/原语写入的通路，避免同一调用重复入队。保持 JS 默认路径；候选不排序其他 API 或后台事件，不提供跨进程 FIFO。Rust worker 仍共享，别的会话的 Rust 命令可能等同一个 worker；候选证明的是没有全局应用写入锁，未承诺消除 worker 或 SQLite 争用。取消、断连、过载及运行中的硬停止行为需在正式启用前另行验收。

```sh
CARGO="$HOME/.cargo/bin/cargo" node tests/rust-command-order.mjs
```
