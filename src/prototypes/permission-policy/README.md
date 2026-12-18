# permission-policy

会话权限档位的唯一实现。`team-runtime-host` 与 `r5-sealed-api` 都只引用这里，不再各自判断档位或过滤工具。

## 三档

| 档位 | 文件 | Bash | Bash 网络 |
|---|---|---|---|
| `read-only` | 只读 | 拒绝执行 | 不适用 |
| `workspace-write` | 仅工作区根内写 | 必须经沙箱 | 沙箱阻断 |
| `full-access`（别名 `danger-full-access`） | 档位本身不再收紧 | 操作员显式打开后使用本机 Bash | 不限制 |

- 未设置 `conversation-permission` 时使用 `DEFAULT_MODE`（`workspace-write`）。存储值是显式 JSON 字符串，不再用"键存在"推断档位。
- `granted_tools` 只做收紧，成员设置不能扩大工具授权。`exec` 和 `list_directory` 已移除；目录浏览使用同一个 `bash`。
- `available_modes` 返回三档及可用原因；full-access 受操作员闸门限制。
- **未实现 approval policy**：没有逐命令审批通道。

## 测试

```sh
~/.cargo/bin/cargo test --offline --manifest-path src/prototypes/permission-policy/Cargo.toml
```
