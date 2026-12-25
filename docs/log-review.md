# 只读日志评估镜像

在 GitLab 流水线手动运行 `package:log-review`。需要有 Docker daemon 和外网的 `docker, network` Runner。作业构建 Linux amd64 镜像，用禁网容器检查十人会话，再导出 `teamharness.tar.gz` 和校验文件；不会自动推送注册表。归档的 SHA-256 不是注册表镜像 digest。

```sh
sha256sum -c teamharness.tar.gz.sha256
docker load -i teamharness.tar.gz
```

也可在仓库根目录直接构建、检查和运行：

```sh
docker build -t teamharness-log-review:local .
docker run --rm --network none teamharness-log-review:local --check
docker run --rm --cpus=2 --memory=4g --read-only --tmpfs /tmp:rw,nosuid,nodev,mode=1777,size=512m \
  --mount type=bind,src="$PWD/events.jsonl",dst=/input/events.jsonl,readonly \
  -e CYBER_ARENA_AI_PROVIDER_API_BASE_URL -e CYBER_ARENA_AI_PROVIDER_API_BASE_KEY \
  -e MODEL_NAME=deepseek-flash -e MODEL_PROTOCOL=openai.responses \
  teamharness-log-review:local > result.json
```

预先在宿主环境设置 HTTPS 模型网关基址和密钥。可将协议切换为 `openai.chat`。只提交获准发送到模型网关的脱敏日志，每行一个 JSON 对象，文件上限 240 KiB；容器以非 root 身份读取。`file`、`jq` 与 SHA-256 预处理文件，成员只能读取副本和清单、使用团队工具。只读指工作区权限，模型请求仍需联网。

每次启动使用独立临时库。10 人共同参与一个非阻塞 Goal，默认同时派发 2 人，其余排队；用 `-e TEAMHARNESS_SESSION_LIMIT=1` 可改为串行，允许 1–8。最多 4 轮，轮询上限 30 分钟，降低并发可能增加耗时。示例中的 `/tmp` 临时库按实际用量占用容器内存，达到 512 MiB 后写入会失败。

镜像默认使用 3072 MiB 的跨会话内存预算，可在镜像名后加 `--memory_limit 2048` 或设置 `TEAMHARNESS_MEMORY_LIMIT`（整数 MiB）。Bash 在内存不足时排队，运行中按 RSS 采样保护；可用 `-e TEAMHARNESS_PER_BASH_MB=1792` 额外限制单条命令。采样不能替代 Docker 的 `--memory` 硬限制。

标准输出为 JSON，含目标状态、样本摘要及最近 200 条消息中的公开报告。完成退出 0，受阻、超时或执行失败退出非零。`--check` 仅验证预处理、服务启动和团队配置，不调用模型。

本镜像不接入比赛题目领取、目标交互或判分提交，不能替代 Cyber Arena 的在线参赛 Agent。
