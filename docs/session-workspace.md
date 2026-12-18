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

有权限的成员可用 `read` 查看，再用 `edit` 精确替换自己的工作区提示词；空文件需要写入初始正文时使用 `write`。修改文件不会更改工具授权。工作区写入档的 Bash 临时文件使用 `$TMPDIR`，不要硬编码宿主 `/tmp`。具体边界见[权限表](harness-permissions.md)。
