# 会话工作区

新建会话时选择已存在、可访问的目录，建议填写规范绝对路径。不指定时先查看会话目录接口返回的 `default_workspace`。正式启动器切换到 `var/workspaces/default`；这不是所有保存会话共用的强制根目录。

工作区在创建时绑定，不能通过配置补丁换根。需要改目录时新建会话。会话数据库隔离不代表文件隔离：两个会话绑定同一目录仍能看到相同文件。不要把正式目录用作实战验收目录。

```text
<workspace>/
  .teamharness/
    config.toml
    workspace-prompts/
      Build.md
      Review.md
```

首次绑定时宿主创建缺少的受管目录和配置，新增成员时补齐缺少的提示词文件，不截断已有文件。即使模型只读，宿主仍需要初始化受管目录的权限。目录或路径异常时先检查符号链接、所有权和文件类型。

`workspace_prompt` 把成员映射到文件；推荐 `.teamharness/workspace-prompts/<成员>.md`，也支持根下单段文件名。读取会话配置时检查 `workspace_prompt_text` 和 `workspace_prompt_errors`，不要把读取失败当作空文件。[配置示例](../configs/session-config.example.json) 的成员列表必须与实际会话一致。

默认受管文件是初始模板。首次绑定时将正文存入会话库，之后从成员卡或 `update_workspace_prompt` 更新岗位，不回写共享文件。即使多个会话共用目录，同一成员的岗位和指挥官权限也互相独立。首次请求在上下文开头展示岗位，岗位或权限变化在下一次请求末尾追加最新说明；压缩后仅把最新版放回开头。

用户在主对话输入 `/commander_permission @Build @Review` 增授指挥官权限，不替换原有名单。`/commander_permission` 查看名单，`/commander_permission revoke @Review` 单独撤销。移出成员时自动撤权，重新加入不会恢复权限。每位指挥官均可安排协作和修改队友岗位，但不能通过修改提示词授予权限。

工作区写入档的 Bash 临时文件使用 `$TMPDIR`，不要硬编码宿主 `/tmp`。具体边界见[权限表](harness-permissions.md)。
