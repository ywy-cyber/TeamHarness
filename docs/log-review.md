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
docker run --rm --read-only --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --mount type=bind,src="$PWD/events.jsonl",dst=/input/events.jsonl,readonly \
  -e CYBER_ARENA_AI_PROVIDER_API_BASE_URL -e CYBER_ARENA_AI_PROVIDER_API_BASE_KEY \
  -e MODEL_NAME=deepseek-flash -e MODEL_PROTOCOL=openai.responses \
  teamharness-log-review:local > result.json
```

预先在宿主环境设置 HTTPS 模型网关基址和密钥。可将协议切换为 `openai.chat`。只提交获准发送到模型网关的脱敏日志，每行一个 JSON 对象，文件上限 240 KiB；容器以非 root 身份读取。`file`、`jq` 与 SHA-256 预处理文件，成员只能读取副本和清单、使用团队工具。只读指工作区权限，模型请求仍需联网。

每次启动使用独立临时库。10 人共同参与一个非阻塞 Goal，遵守现行 8 个并发槽限制，最多 4 轮，轮询上限 30 分钟。标准输出为 JSON，含目标状态、样本摘要及最近 200 条消息中的公开报告。完成退出 0，受阻、超时或执行失败退出非零。`--check` 仅验证预处理、服务启动和团队配置，不调用模型。

本镜像不接入比赛题目领取、目标交互或判分提交，不能替代 Cyber Arena 的在线参赛 Agent。
