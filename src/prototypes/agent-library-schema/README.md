# teamharness-agent-library

P4 Agent 库记录 schema 的纯 Rust 实现：显式字段白名单、旧记录投影、数值版本排序、重放/冲突决策、凭据引用校验。不碰数据库、不读凭据、不联网；事务与落盘在 `team-runtime-host`。

```sh
CARGO_TARGET_DIR="$PWD/tmp/p4-schema-target" ~/.cargo/bin/cargo test --offline \
  --manifest-path src/prototypes/agent-library-schema/Cargo.toml
```

公开入口：`parse_draft`、`parse_model`、`legacy_record`、`canonical_record`、`project`、`sort_records`、`resolve_version`、`validate_credential_ref`。用户配置见[成员与模型](../../../docs/configuration.md)，接口见 [API](../../../docs/API.md)。
