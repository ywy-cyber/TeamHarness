//! Rust replacement for the Node `loadProfiles`/`runStatus` validation used
//! by `serve-operations`. It deliberately mirrors the Node config contract
//! (profile fields, credential resolution, ready/offline/missing states).

use serde_json::{Value, json};
use std::{env, fs, path::{Path, PathBuf}};

type Failure = (&'static str, String);

const PROFILE_FIELDS: &[&str] = &[
    "provider_id", "base_url", "api", "model", "credential_ref", "system_prompt",
    "workspace", "timeout_ms", "max_output", "length_retry_max_output", "max_turns",
    "context_window", "max_context_chars", "retries", "network", "tools", "compaction", "reasoning_effort",
    "permission_mode",
];
const BAZHI_ENDPOINT: &str = "https://ai-api-gateway.app.baizhi.cloud/api/openai";
const BAZHI_REFERENCE: &str = "auth_tokens:baizhi_api_key";

fn invalid(message: impl Into<String>) -> Failure {
    ("config", message.into())
}

fn env_reference(value: &str) -> bool {
    let Some(name) = value.strip_prefix("env:") else { return false; };
    !name.is_empty() && name.bytes().enumerate().all(|(index, byte)| {
        byte == b'_' || byte.is_ascii_uppercase() || (index > 0 && byte.is_ascii_digit())
    })
}

fn valid_https(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix("https://") else { return false; };
    if rest.is_empty() || rest.contains(char::is_whitespace) || rest.contains('?') || rest.contains('#')
        || rest.contains('\\')
    {
        return false;
    }
    let authority = rest.split('/').next().unwrap_or_default();
    !authority.is_empty() && !authority.contains('@')
}

fn home_dir() -> Option<PathBuf> {
    env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")).map(PathBuf::from)
}

fn read_credentials(config: &Path) -> std::collections::BTreeMap<String, String> {
    let Some(directory) = config.parent() else { return Default::default(); };
    let Ok(bytes) = fs::read(directory.join("teamharness.credentials.json")) else { return Default::default(); };
    let Ok(Value::Object(values)) = serde_json::from_slice::<Value>(&bytes) else { return Default::default(); };
    values.into_iter().filter_map(|(name, value)| {
        let valid = !name.is_empty() && name.len() <= 128 && name.bytes().enumerate().all(|(index, byte)| {
            byte == b'_' || byte.is_ascii_uppercase() || (index > 0 && byte.is_ascii_digit())
        });
        valid.then(|| value.as_str().map(|text| (name, text.to_owned()))).flatten()
    }).collect()
}

fn credential_value(profile: &Value, saved: &std::collections::BTreeMap<String, String>) -> Option<String> {
    let reference = profile["credential_ref"].as_str().unwrap_or_default();
    if env_reference(reference) {
        let name = &reference[4..];
        return env::var(name).ok().map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .or_else(|| saved.get(name).map(|value| value.trim().to_owned()))
            .filter(|value| !value.is_empty());
    }
    let endpoint = profile["base_url"].as_str().unwrap_or_default().trim_end_matches('/');
    if reference == BAZHI_REFERENCE && profile["provider_id"].as_str() == Some("baizhi")
        && endpoint == BAZHI_ENDPOINT
    {
        let path = home_dir()?.join("Documents").join("Fuhua").join("auth_tokens.json");
        let document: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        let key = document["baizhi_api_key"].as_str()?.trim();
        return (!key.is_empty()).then(|| key.to_owned());
    }
    None
}

fn run_status(profile: &Value, saved: &std::collections::BTreeMap<String, String>) -> &'static str {
    if !profile["network"].as_bool().unwrap_or(false) {
        return "offline";
    }
    if credential_value(profile, saved).is_some() { "ready" } else { "missing_credential" }
}

fn integer_field(profile: &Value, field: &str, fallback: Option<i64>, ceiling: i64) -> Result<i64, Failure> {
    let value = match profile.get(field) {
        Some(value) => value.as_i64().ok_or_else(|| invalid(format!("非法 {field}")))?,
        None => fallback.ok_or_else(|| invalid(format!("缺少 {field}")))?,
    };
    if value <= 0 || value > ceiling { return Err(invalid(format!("非法 {field}"))); }
    Ok(value)
}

fn workspace_path(profile: &Value) -> Result<(String, PathBuf), Failure> {
    let raw = profile["workspace"].as_str().filter(|value| !value.is_empty())
        .ok_or_else(|| invalid("缺少字符串 workspace"))?;
    let candidate = Path::new(raw);
    let absolute = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        env::current_dir().map_err(|error| invalid(error.to_string()))?.join(candidate)
    };
    let canonical = fs::canonicalize(&absolute).map_err(|_| invalid("workspace 必须是已有目录"))?;
    if !canonical.is_dir() { return Err(invalid("workspace 必须是已有目录")); }
    let mut text = canonical.to_string_lossy().into_owned();
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        text = rest.to_owned();
    }
    let path = PathBuf::from(&text);
    Ok((text, path))
}

fn validate_profile(name: &str, value: &Value) -> Result<Value, Failure> {
    let _ = name;
    let fields = value.as_object().ok_or_else(|| invalid("配置须为对象"))?;
    if let Some(unknown) = fields.keys().find(|field| !PROFILE_FIELDS.contains(&field.as_str())) {
        return Err(invalid(format!("未知配置字段: {unknown}")));
    }
    for field in ["provider_id", "base_url", "api", "model", "credential_ref", "system_prompt"] {
        if !fields.get(field).and_then(Value::as_str).is_some_and(|text| !text.is_empty()) {
            return Err(invalid(format!("缺少字符串 {field}")));
        }
    }
    if fields.get("api").and_then(Value::as_str) != Some("openai-chat-completions") {
        return Err(invalid("仅支持显式 openai-chat-completions"));
    }
    if !valid_https(fields.get("base_url").and_then(Value::as_str).unwrap_or_default()) {
        return Err(invalid("base_url 必须是无凭据/查询参数的 HTTPS URL"));
    }
    let reference = fields.get("credential_ref").and_then(Value::as_str).unwrap_or_default();
    if !env_reference(reference) {
        let provider = fields.get("provider_id").and_then(Value::as_str);
        let endpoint = fields.get("base_url").and_then(Value::as_str).unwrap_or_default().trim_end_matches('/');
        if reference != BAZHI_REFERENCE || provider != Some("baizhi") || endpoint != BAZHI_ENDPOINT {
            return Err(invalid("凭据须引用 env:变量名，或使用百智云官方端点的 auth_tokens 引用"));
        }
    }
    // Defaults and validation mirroring Node `config()`.
    integer_field(value, "timeout_ms", Some(10_000), 300_000)?;
    let max_output = integer_field(value, "max_output", Some(1_024), 262_144)?;
    if let Some(window) = fields.get("context_window") {
        if !window.as_i64().is_some_and(|n| n > max_output && n <= 2_000_000) {
            return Err(invalid("context_window 必须大于 max_output 且不超过 2000000"));
        }
    }
    integer_field(value, "max_turns", Some(8), 100)?;
    integer_field(value, "max_context_chars", Some(60_000), 12_000_000)?;
    if let Some(value) = fields.get("length_retry_max_output") {
        let amount = value.as_i64().ok_or_else(|| invalid("非法 length_retry_max_output"))?;
        if amount <= 0 || amount > 262_144 { return Err(invalid("非法 length_retry_max_output")); }
    }
    if let Some(compaction) = fields.get("compaction") {
        let Some(object) = compaction.as_object() else { return Err(invalid("compaction 须为明确对象")); };
        if object.keys().any(|key| !["enabled", "contextWindow", "reserveTokens", "keepRecentTokens"].contains(&key.as_str())) {
            return Err(invalid("compaction 含未知字段"));
        }
        let enabled = object.get("enabled").and_then(Value::as_bool).unwrap_or(true);
        let window = object.get("contextWindow").and_then(Value::as_i64)
            .filter(|value| (1..=2_000_000).contains(value)).ok_or_else(|| invalid("非法 compaction.contextWindow"))?;
        let reserve = object.get("reserveTokens").and_then(Value::as_i64).unwrap_or(16_384);
        let keep = object.get("keepRecentTokens").and_then(Value::as_i64).unwrap_or(20_000);
        if !(1..=2_000_000).contains(&reserve) || !(1..=2_000_000).contains(&keep) {
            return Err(invalid("非法 compaction 保留量"));
        }
        if reserve + keep >= window { return Err(invalid("压缩保留量与前留量之和必须小于上下文窗口")); }
        if enabled && reserve < max_output { return Err(invalid("自动压缩前留 token 不能小于 max_output")); }
    }
    if fields.get("retries").is_some_and(|value| value.as_i64() != Some(0)) {
        return Err(invalid("第一版不自动重试"));
    }
    if fields.get("network").is_some_and(|value| !value.is_boolean()) {
        return Err(invalid("network 须为布尔值"));
    }
    if let Some(tools) = fields.get("tools") {
        let Some(tools) = tools.as_array() else { return Err(invalid("tools 须为唯一名称列表")); };
        let mut seen = std::collections::BTreeSet::new();
        for tool in tools {
            let Some(tool) = tool.as_str() else { return Err(invalid("tools 须为唯一名称列表")); };
            if !seen.insert(tool) { return Err(invalid("tools 须为唯一名称列表")); }
        }
    }
    if let Some(effort) = fields.get("reasoning_effort") {
        if !effort.as_str().is_some_and(|value| ["default", "off", "low", "medium", "high", "max"].contains(&value)) {
            return Err(invalid("思考程度必须是已声明档位"));
        }
    }
    if let Some(mode) = fields.get("permission_mode") {
        if !mode.as_str().is_some_and(|value| ["read-only", "workspace-write", "full-access"].contains(&value)) {
            return Err(invalid("未知会话权限档位，禁止执行"));
        }
    }
    let (workspace, _path) = workspace_path(value)?;
    let mut normalized = fields.clone();
    normalized.insert("network".into(), json!(fields.get("network").and_then(Value::as_bool).unwrap_or(false)));
    normalized.insert("tools".into(), fields.get("tools").cloned().unwrap_or_else(|| json!([])));
    normalized.insert("workspace".into(), json!(workspace));
    Ok(Value::Object(normalized))
}

pub(crate) fn resolve_profile(document: &Value, name: &str, profile: &Value) -> Result<Value, Failure> {
    let mut fields = profile.as_object().cloned().ok_or_else(|| invalid("模型配置须为对象"))?;
    let provider = fields.remove("provider").and_then(|v| v.as_str().map(str::to_owned))
        .ok_or_else(|| invalid(format!("模型 {name} 须引用供应商")))?;
    let connection = document["providers"][&provider].as_object()
        .ok_or_else(|| invalid(format!("模型 {name} 引用不存在的供应商")))?;
    for key in ["provider_id", "base_url", "api", "credential_ref", "network"] {
        if fields.contains_key(key) { return Err(invalid("连接配置须定义在供应商层")); }
        if let Some(value) = connection.get(key) { fields.insert(key.to_owned(), value.clone()); }
    }
    Ok(Value::Object(fields))
}

pub fn check_config(config: &Path) -> Result<(Value, PathBuf), Failure> {
    let document: Value = serde_json::from_slice(&fs::read(config).map_err(|error| invalid(error.to_string()))?)
        .map_err(|error| invalid(error.to_string()))?;
    let saved_credentials = read_credentials(config);
    let profiles = document.get("profiles").and_then(Value::as_object)
        .ok_or_else(|| invalid("profiles 须为命名配置对象"))?;
    let mut validated = serde_json::Map::new();
    let mut workspaces = std::collections::BTreeSet::new();
    let mut workspace_path = None;
    for (name, profile) in profiles {
        let normalized = validate_profile(name, &resolve_profile(&document, name, profile)?)?;
        let path = normalized["workspace"].as_str().ok_or_else(|| invalid("workspace 路径无效"))?.to_owned();
        workspaces.insert(path.clone());
        workspace_path = Some(PathBuf::from(path));
        validated.insert(name.clone(), normalized);
    }
    if workspaces.len() != 1 {
        return Err(invalid("approved config profiles must share one workspace root"));
    }
    let active = document.get("active").and_then(Value::as_str)
        .filter(|name| validated.contains_key(*name))
        .ok_or_else(|| invalid("active 须引用已有 profile"))?;
    let workspace = workspace_path.expect("one profile workspace");
    let active_ready = validated.get(active).is_some_and(|profile| run_status(profile, &saved_credentials) == "ready");
    if !active_ready {
        return Err(invalid("operator-approved Pi config must be valid and its active profile ready"));
    }
    let presets = match document.get("agent_presets") {
        None | Some(Value::Null) => serde_json::Map::new(),
        Some(Value::Object(presets)) => presets.clone(),
        Some(_) => return Err(invalid("agent_presets 须为 Agent 名到 profile 名的映射")),
    };
    for (agent, profile) in &presets {
        let valid_name = (1..=32).contains(&agent.chars().count())
            && agent.chars().all(|character| character.is_ascii_alphanumeric()
                || character == '_' || character == '-' || ('\u{4e00}'..='\u{9fff}').contains(&character));
        if !valid_name || matches!(agent.to_lowercase().as_str(), "user" | "harness") {
            return Err(invalid("非法 Agent 预设名"));
        }
        if !profile.as_str().is_some_and(|name| validated.contains_key(name)) {
            return Err(invalid("Agent 预设引用了不存在的 profile"));
        }
    }
    let entries: Vec<(String, String)> = if presets.is_empty() {
        ["A", "B", "C"].iter().map(|id| ((*id).to_owned(), active.to_owned())).collect()
    } else {
        presets.into_iter().map(|(agent, profile)| (agent, profile.as_str().unwrap_or_default().to_owned())).collect()
    };
    let presets: Vec<Value> = entries.into_iter().filter_map(|(id, profile)| {
        let settings = validated.get(&profile)?;
        Some(json!({
            "id": id, "profile": profile,
            "model": settings["model"], "tools": settings["tools"], "network": settings["network"],
            "run_status": run_status(settings, &saved_credentials),
        }))
    }).collect();
    Ok((Value::Array(presets), workspace))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn document(mut model: Value) -> Value {
        let fields = model.as_object_mut().unwrap();
        let mut provider = serde_json::Map::new();
        for key in ["provider_id", "base_url", "api", "credential_ref", "network"] {
            if let Some(value) = fields.remove(key) { provider.insert(key.into(), value); }
        }
        fields.insert("provider".into(), json!("test"));
        json!({"active":"p","providers":{"test":provider},"profiles":{"p":model}})
    }

    #[test]
    fn one_provider_resolves_distinct_model_budgets() {
        let (root, workspace) = fixture();
        let mut config = document(profile(&workspace));
        for (name, window, output, effort) in [("p",8192,1024,"low"),("q",1048576,262144,"high")] {
            let mut model = config["profiles"]["p"].clone();
            model["model"] = json!(name);
            model["context_window"] = json!(window);
            model["max_output"] = json!(output);
            model["reasoning_effort"] = json!(effort);
            config["profiles"][name] = model;
            let resolved = resolve_profile(&config,name,&config["profiles"][name]).unwrap();
            assert_eq!(resolved["context_window"],window);
            assert_eq!(resolved["max_output"],output);
            assert_eq!(resolved["reasoning_effort"],effort);
            assert_eq!(resolved["base_url"], config["providers"]["test"]["base_url"]);
            validate_profile(name,&resolved).unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }

    fn fixture() -> (PathBuf, PathBuf) {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!("teamharness-config-{}-{stamp}", std::process::id()));
        let workspace = directory.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        (directory, workspace)
    }

    fn profile(workspace: &Path) -> Value {
        json!({"provider_id":"fixture", "base_url":"https://example.invalid/v1",
            "api":"openai-chat-completions", "model":"fixture-model",
            "credential_ref":"env:HARNESS_CONFIG_TEST_KEY", "system_prompt":"fixture",
            "workspace":workspace.to_string_lossy(), "network":true, "timeout_ms":1000})
    }

    #[test]
    fn validates_ready_profiles_and_defaults_presets() {
        unsafe { std::env::set_var("HARNESS_CONFIG_TEST_KEY", "fixture-key"); }
        let (directory, workspace) = fixture();
        let config = directory.join("config.json");
        fs::write(&config, document(profile(&workspace)).to_string()).unwrap();
        let (presets, resolved) = check_config(&config).unwrap();
        assert_eq!(resolved, workspace);
        let presets = presets.as_array().unwrap();
        assert_eq!(presets.len(), 3);
        assert_eq!(presets[0]["id"], "A");
        assert_eq!(presets[0]["run_status"], "ready");
        assert_eq!(presets[0]["tools"], json!([]));
        unsafe { std::env::remove_var("HARNESS_CONFIG_TEST_KEY"); }
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn resolves_env_reference_from_saved_credentials_file() {
        unsafe { std::env::remove_var("HARNESS_CONFIG_FILE_KEY"); }
        let (directory, workspace) = fixture();
        let mut profile = profile(&workspace);
        profile["credential_ref"] = json!("env:HARNESS_CONFIG_FILE_KEY");
        let config = directory.join("config.json");
        fs::write(&config, document(profile).to_string()).unwrap();
        fs::write(directory.join("teamharness.credentials.json"),
            r#"{"HARNESS_CONFIG_FILE_KEY":"saved-key"}"#).unwrap();
        let (presets, _) = check_config(&config).expect("saved credential should mark profile ready");
        assert_eq!(presets[0]["run_status"], "ready");
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn rejects_invalid_config_fields_and_credentials() {
        unsafe { std::env::set_var("HARNESS_CONFIG_TEST_KEY", "fixture-key"); }
        let (directory, workspace) = fixture();
        let config = directory.join("config.json");
        let mut bad = profile(&workspace);
        bad["base_url"] = json!("http://example.invalid/v1");
        fs::write(&config, document(bad).to_string()).unwrap();
        assert_eq!(check_config(&config).unwrap_err().0, "config");
        let mut bad = profile(&workspace);
        bad["extra"] = json!(1);
        fs::write(&config, document(bad).to_string()).unwrap();
        assert!(check_config(&config).is_err());
        let mut bad = profile(&workspace);
        bad["credential_ref"] = json!("env:HARNESS_CONFIG_TEST_MISSING");
        fs::write(&config, document(bad).to_string()).unwrap();
        assert!(check_config(&config).is_err());
        let mut bad = profile(&workspace);
        bad["workspace"] = json!(directory.join("missing"));
        fs::write(&config, document(bad).to_string()).unwrap();
        assert!(check_config(&config).is_err());
        unsafe { std::env::remove_var("HARNESS_CONFIG_TEST_KEY"); }
        let _ = fs::remove_dir_all(directory);
    }
}
