# permission-policy

会话权限档位的唯一实现。`team-runtime-host` 与 `r5-sealed-api` 都只引用这里，不再各自判断档位或过滤工具。

## 三档

| 档位 | 文件 | exec | 网络 |
|---|---|---|---|
| `read-only` | 只读 | 不授予 | 仍受 profile `network` 闸门约束 |
| `workspace-write` | 仅工作区根内写 | 固定白名单，禁 shell 解释器 | 同上 |
| `full-access`（别名 `danger-full-access`） | 档位本身不再收紧 | 白名单可经环境变量放宽，仍禁 shell 解释器 | 同上 |

- 未设置 `conversation-permission` 时使用 `DEFAULT_MODE`（`workspace-write`）。存储值是显式 JSON 字符串，不再用"键存在"推断档位。
- `granted_tools` 是唯一的工具过滤函数：档位只做收紧，profile `tools` 始终是上限，成员设置只能再收窄。`bash` 永远不授予。
- `available_modes` 返回三档真枚举，每档带 `available`、`reason` 与实际 `tools`。profile 未授对应工具时该档不可用，并说明原因。
- exec 白名单：默认只允许 `/bin/pwd`、`/bin/echo`、`/usr/bin/true`、`/usr/bin/false`；`exec` 档位可经 `TEAMHARNESS_EXEC_ALLOWLIST`（冒号分隔的绝对路径）放宽，`bash`/`sh`/`zsh` 等解释器无条件拒绝。
- **未实现 approval policy**：本工程没有审批通道，exec 仍是白名单，不会弹出确认，也没有审批状态机。

## 测试

```sh
~/.cargo/bin/cargo test --offline --manifest-path src/prototypes/permission-policy/Cargo.toml
```
