use serde_json::{Value, json};
use teamharness_agent_library as schema;

fn profiles() -> Value {
    json!({
        "fixture": {
            "provider_id": "fixture",
            "base_url": "https://example.invalid/v1",
            "api": "openai-chat-completions",
            "model": "fixture-model",
            "credential_ref": "env:P4_TEST_KEY",
            "system_prompt": "fixture system",
            "workspace": "/tmp",
            "network": false,
            "tools": []
        }
    })
}

fn model() -> Value {
    json!({
        "provider_id": "fixture",
        "base_url": "https://example.invalid/v1",
        "api": "openai-chat-completions",
        "credential_ref": "env:P4_TEST_KEY",
        "network": false,
        "name": "fixture-model"
    })
}

fn canonical_draft() -> Value {
    json!({
        "id": "coder",
        "version": 10,
        "personal_prompt": "只改指定的文件，先读再写。",
        "model": model(),
        "profile": "fixture",
        "tools": ["view", "edit"]
    })
}

#[test]
fn canonical_write_and_read_shape_is_complete() {
    let draft = schema::parse_draft(&canonical_draft()).expect("canonical draft");
    let schema::Draft::Canonical(canonical) = &draft else { panic!("expected canonical") };
    let record = schema::canonical_record(canonical, 10, "fixture", 1_700_000_000_000);
    for field in ["id", "version", "personal_prompt", "model", "profile", "tools", "created_at"] {
        assert!(record.get(field).is_some(), "missing {field}");
    }
    assert_eq!(record["personal_prompt"], json!("只改指定的文件，先读再写。"));
    assert_eq!(record["model"]["provider_id"], json!("fixture"));
    assert_eq!(record["model"]["credential_ref"], json!("env:P4_TEST_KEY"));
    assert_eq!(record["model"]["network"], json!(false));
    assert_eq!(record["model"]["name"], json!("fixture-model"));
    assert_eq!(record["tools"], json!(["view", "edit"]));
    assert_eq!(record["created_at"], json!(1_700_000_000_000_i64));
}

#[test]
fn personal_prompt_may_be_empty_and_is_utf16_limited() {
    let mut draft = canonical_draft();
    draft["personal_prompt"] = json!("");
    let parsed = schema::parse_draft(&draft).expect("empty personal prompt is allowed");
    assert!(matches!(parsed, schema::Draft::Canonical(_)));

    draft["personal_prompt"] = json!("😀".repeat(5001));
    let error = schema::parse_draft(&draft).expect_err("10002 UTF-16 units rejected");
    assert!(error.message().contains("personal_prompt"), "{}", error.message());
}

#[test]
fn legacy_record_projects_to_new_shape() {
    let legacy_draft = json!({"id": "legacy", "profile": "fixture", "prompt": "旧提示词"});
    assert!(matches!(schema::parse_draft(&legacy_draft).expect("legacy draft"), schema::Draft::Legacy(_)));
    let legacy = json!({"id": "legacy", "version": 1, "profile": "fixture", "prompt": "旧提示词"});
    let projected = schema::project(&legacy, &profiles()).expect("legacy projection");
    assert_eq!(projected["id"], json!("legacy"));
    assert_eq!(projected["version"], json!(1));
    assert_eq!(projected["personal_prompt"], json!("旧提示词"));
    assert_eq!(projected["profile"], json!("fixture"));
    assert_eq!(projected["model"]["provider_id"], json!("fixture"));
    assert_eq!(projected["model"]["base_url"], json!("https://example.invalid/v1"));
    assert_eq!(projected["model"]["api"], json!("openai-chat-completions"));
    assert_eq!(projected["model"]["credential_ref"], json!("env:P4_TEST_KEY"));
    assert_eq!(projected["model"]["network"], json!(false));
    assert_eq!(projected["model"]["name"], json!("fixture-model"));
    assert_eq!(projected["created_at"], Value::Null);
    assert!(projected.get("prompt").is_none(), "raw prompt is not part of the new shape");
}

#[test]
fn legacy_record_without_profile_config_keeps_readable() {
    let legacy = json!({"id": "stale", "version": 1, "profile": "removed", "prompt": "旧"});
    let projected = schema::project(&legacy, &profiles()).expect("stale profile still lists");
    assert_eq!(projected["personal_prompt"], json!("旧"));
    assert_eq!(projected["model"], Value::Null);
}

#[test]
fn versions_sort_numerically_not_lexicographically() {
    let mut records = vec![
        json!({"id": "coder", "version": 10}),
        json!({"id": "coder", "version": 9}),
        json!({"id": "coder", "version": 2}),
    ];
    schema::sort_records(&mut records);
    assert_eq!(records.iter().map(|record| record["version"].as_i64().unwrap()).collect::<Vec<_>>(),
        vec![2, 9, 10]);
}

#[test]
fn replay_is_idempotent_and_same_version_different_content_conflicts() {
    let intended = json!({"id": "coder", "version": 4, "personal_prompt": "same",
        "model": model(), "profile": "fixture", "created_at": 1});
    let mut stored = intended.clone();
    stored["created_at"] = json!(999);
    assert_eq!(schema::resolve_version(3, Some(4), Some(&stored), &intended).unwrap(),
        schema::Resolution::Replay(stored.clone()));
    assert_eq!(schema::resolve_version(3, Some(4), None, &intended).unwrap(),
        schema::Resolution::Create(4));

    let mut changed = intended.clone();
    changed["personal_prompt"] = json!("different");
    let conflict = schema::resolve_version(3, Some(4), Some(&stored), &changed)
        .expect_err("same version different content must conflict");
    assert_eq!(conflict.code(), "agent_library");
    assert!(conflict.message().contains("拒绝覆盖"), "{}", conflict.message());

    let gap = schema::resolve_version(3, Some(9), None, &intended)
        .expect_err("version gaps are rejected");
    assert!(gap.message().contains("新版本必须为 4"), "{}", gap.message());

    assert_eq!(schema::resolve_version(3, None, None, &intended).unwrap(),
        schema::Resolution::Create(4));
}

#[test]
fn unknown_fields_are_rejected_by_name() {
    let mut draft = canonical_draft();
    draft["extra"] = json!(true);
    let error = schema::parse_draft(&draft).expect_err("unknown draft field");
    assert_eq!(error.code(), "agent_library");
    assert!(error.message().contains("extra"), "{}", error.message());

    let mut draft = canonical_draft();
    draft["model"]["token"] = json!("plain");
    let error = schema::parse_draft(&draft).expect_err("unknown model field");
    assert!(error.message().contains("model 未知字段: token"), "{}", error.message());

    let mut draft = canonical_draft();
    draft["prompt"] = json!("legacy prompt mixed in");
    let error = schema::parse_draft(&draft).expect_err("mixed legacy field");
    assert_eq!(error.code(), "agent_library");
}

#[test]
fn credentials_must_be_references() {
    let mut draft = canonical_draft();
    draft["model"]["credential_ref"] = json!("sk-live-plaintext-secret");
    let error = schema::parse_draft(&draft).expect_err("plaintext credential");
    assert_eq!(error.code(), "credential");
    assert!(error.message().contains("env:"), "{}", error.message());

    let mut draft = canonical_draft();
    draft["model"]["credential_ref"] = json!("env:lowercase_is_invalid");
    let error = schema::parse_draft(&draft).expect_err("malformed env reference");
    assert_eq!(error.code(), "credential");

    let mut draft = canonical_draft();
    draft["model"]["credential_ref"] = json!("env:P4_TEST_KEY");
    assert!(schema::parse_draft(&draft).is_ok());

    let mut baizhi = canonical_draft();
    baizhi["model"] = json!({"provider_id": "baizhi",
        "base_url": "https://ai-api-gateway.app.baizhi.cloud/api/openai",
        "api": "openai-chat-completions", "credential_ref": "auth_tokens:baizhi_api_key",
        "network": true});
    assert!(schema::parse_draft(&baizhi).is_ok(), "official baizhi auth_tokens reference");

    let mut foreign = canonical_draft();
    foreign["model"]["credential_ref"] = json!("auth_tokens:someone_else");
    let error = schema::parse_draft(&foreign).expect_err("foreign auth_tokens reference");
    assert_eq!(error.code(), "credential");
}

#[test]
fn model_requires_https_and_known_api() {
    let mut draft = canonical_draft();
    draft["model"]["base_url"] = json!("http://example.invalid/v1");
    let error = schema::parse_draft(&draft).expect_err("plain http");
    assert!(error.message().contains("HTTPS"), "{}", error.message());

    let mut draft = canonical_draft();
    draft["model"]["base_url"] = json!("https://user:pass@example.invalid/v1");
    let error = schema::parse_draft(&draft).expect_err("credential in url");
    assert!(error.message().contains("凭据"), "{}", error.message());

    let mut draft = canonical_draft();
    draft["model"]["api"] = json!("anthropic");
    let error = schema::parse_draft(&draft).expect_err("unknown api");
    assert!(error.message().contains("openai-chat-completions"), "{}", error.message());
}

#[test]
fn legacy_profile_type_error_matches_old_profile_lookup() {
    let draft = json!({"id": "coder", "profile": null, "prompt": "ok"});
    let error = schema::parse_draft(&draft).expect_err("null profile");
    assert_eq!(error.message(), "模型 profile 不存在");
}

#[test]
fn legacy_shape_stays_three_fields() {
    let mut draft = json!({"id": "coder", "profile": "fixture", "prompt": "ok"});
    draft["version"] = json!(3);
    let error = schema::parse_draft(&draft).expect_err("legacy shape must not carry version");
    assert_eq!(error.code(), "agent_library");

    let blank = json!({"id": "coder", "profile": "fixture", "prompt": "\u{feff}\u{a0} "});
    assert!(schema::parse_draft(&blank).is_err());
}
