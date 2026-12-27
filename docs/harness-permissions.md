# 会话权限三档

在工作台输入 `/permissions` 查看和切换当前会话的档位；这个命令不发送聊天消息。

| 档位 | 文件 | Bash |
|---|---|---|
| `read-only` | 读取授权范围内的文件；拒绝 `write`、`edit` | 禁用 |
| `workspace-write` | 读写限于工作区；原生写工具拒绝符号链接和多硬链接文件 | macOS 用 Seatbelt，Linux 用 Bubblewrap；沙箱不可用时拒绝，不降级 |
| `full-access`（别名 `danger-full-access`） | 以宿主账号权限访问文件，仍受工具自身限制 | 直接运行本机 Bash，继承宿主账号的文件和网络权限 |

常驻启动脚本 `scripts/serve-persistent.mjs` 默认设置 `TEAMHARNESS_ENABLE_FULL_ACCESS=1`，允许选择 `full-access` 并保留已选此档的会话权限，不改变其他会话的档位。显式设置 `TEAMHARNESS_ENABLE_FULL_ACCESS=0` 可关闭此档。直接启动底层服务时仍需 `--enable-full-access` 或设置该变量为 `1`。完全访问没有逐条审批。

`bash` 是唯一命令工具，目录浏览也走它；旧 `exec` 和 `list_directory` 不再注册或执行。Bash 从绑定的工作区根启动，不提供交互终端。受限 Bash 的 `HOME`、`TMPDIR` 指向工作区内的 `.teamharness/bash-runtime/`，不可访问宿主网络或宿主回环；macOS 沙箱还禁止本地监听。

## 工具授权与切档

- Rust 的 `src/prototypes/permission-policy/src/lib.rs` 定义档位和工具规则。成员配置只能收窄预设的工具范围；实际执行前由宿主重新检查档位、授权和运行代次。Pi 消费宿主授予的工具，不另设 Shell 权限。
- `available_modes` 枚举三个档位；`available` 表示档位是否可选，不保证某成员获授某个工具。实际工具和拒绝原因见 `granted_tools`、`denied_tools` 和 `agents` 的逐成员投影。
- 档位以 JSON 字符串保存在 `conversation-permission`。重复切到已设置的档位不推进代次；变更在同一事务内推进代次、丢弃旧派发并中断旧运行，提交后宿主刷新在途工作器。

工作台创建会话的 API 客户端缺省参数是 `read-only`；不要把它与底层策略读取缺失记录时的 `workspace-write` 回退混淆。建会话和切档都应先检查可用性，最终以服务回执为准。模型供应商联网与 Bash 网络是两项独立权限。

接口字段见 [API](API.md)，回归命令见 [README](../README.md#验收)。
