//! Harness configuration read/write API parity with the Node service.
//!
//! Profiles contain model/credential references; API keys live only in the
//! sibling `teamharness.credentials.json`. The writer stages and validates the
//! document before replacing the config, and restores credentials if the config
//! replacement fails.

use crate::{Reply, operations, storage};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};
use teamharness_permission_policy as policy;

const HARNESS_FIELDS: [&str; 5] = ["agent_colors", "skills_root", "system_prompt", "profiles", "expected_revision"];
const REASONING_OPTIONS: [&str; 6] = ["default", "off", "low", "medium", "high", "max"];
const DEFAULT_HARNESS_SYSTEM_PROMPT: &str = r#"【Harness 通用规范｜最高层，项目与 Agent 均不得覆盖】

## 一、团队工具怎么用
- broadcast 必填 audience、type、subject（简短标题）、text（正文）。聊天用 chat，任务进展用 update。audience=user 延迟同步队友，audience=team 唤醒队友。private 仅限 user，不同步队友。普通模型正文不进入主对话。
- send_message(targets) / send_message(reply_to)：点对点异步送达；发送或回复后继续本轮工作，空闲收件人会被唤醒，忙碌者下一模型轮读取。
- 所有工具可选传 async=true 后台执行，结果稍后自动送达。修改自己的工作区提示词时用 read 和 edit。
- 装填消息不取消已生成的工具调用，当前批次执行完后在下一次推理时读取。以实际回执判断成败；连续写入须先确认前一步成功，再追加。广播冲突表示未发送，读完最新广播再决定是否重发、重发什么内容。
- trace：history 按 agent 查执行历史；默认检索原始消息；协商时用 send_message 或 broadcast 的 type、subject、references 和 evidence，不要用长回复刷屏。
- broadcast 面向用户汇报进度、结果或回应追问，不代替提问。需要裁决用 ask_for_confirmation，提供背景、问题和至少两个选项。还有独立工作时传 async=true，继续推进不依赖该决定的部分。只有对应问题的定向答复才是该问题的回答。禁止提问时在现有权限内自行推进。
- stop_working：结束本轮时，reason 将作为进展公开广播。简述成果、遗留事项和停止原因，不要泄露私信或敏感信息。

## 二、协作纪律
- 队友地位平等，可以反驳、辩论；结论必须带证据（工作区路径、记录 ID、输出）。
- 队伍成员由用户增删；不要假设未列出的成员存在。
- 用户 @ 提及是定向信号：被点名时优先回应；未被点名且没有实质补充时不要抢答。
- 用户明确要求「只回复某内容」或「只做某件事」时严格遵守，不要扩展范围。

## 三、事实与安全
- 不臆造：不确定的事实先查证（读文件、检索、问队友）；查不到就说不知道，不要给看似合理的假答案。
- 任何凭据、令牌都不许写进聊天正文或文件；需要引用时写「见环境变量/配置」，不要复制明文。
- 不执行未授权操作，不绕过权限。不能提问时改用已授权的替代方案，继续可执行的部分，如实报告限制。

## 四、表达
- 面向用户的输出默认使用用户当前使用的语言（中文用户用中文）。"#;

static ENV_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z_][A-Z0-9_]*$").unwrap());
static PROFILE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,32}$").unwrap());
static HTTPS_URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^https://[^\s/]+(/[^\s]*)?$").unwrap());

static COLOR_AGENT_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$").unwrap());

fn color_agent(id: &str) -> bool {
    COLOR_AGENT_ID.is_match(id) && !["user", "system", "harness"].iter().any(|reserved| id.eq_ignore_ascii_case(reserved))
}

fn color_hue(value: &Value) -> bool {
    value.as_u64().is_some_and(|hue| hue < 360)
}

fn agent_colors(document: &Value) -> serde_json::Map<String, Value> {
    document["agent_colors"].as_object().into_iter().flatten()
        .filter(|(id, value)| color_agent(id) && color_hue(value))
        .map(|(id, value)| (id.clone(), value.clone())).collect()
}

/// Pi 模块根需要的三个模块（`pi.mjs` 运行时同样按这三个名字解析）。

/// 某个目录作为 Pi 模块根时的缺口；空表示可用。
fn fail(message: impl Into<String>) -> (&'static str, String) {
    ("config", message.into())
}

fn credentials_path(config: &Path) -> Option<PathBuf> {
    config.parent().map(|directory| directory.join("teamharness.credentials.json"))
}

fn read_document(config: &Path) -> Result<Value, (&'static str, String)> {
    let bytes = fs::read(config).map_err(storage)?;
    let value: Value = serde_json::from_slice(&bytes).map_err(storage)?;
    if !value.is_object() { return Err(fail("部署配置必须是对象")); }
    Ok(value)
}

fn revision(config: &Path) -> String {
    match fs::read(config) {
        Ok(bytes) => {
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            bytes.hash(&mut hasher);
            format!("{:016x}", hasher.finish())
        }
        Err(_) => "0".to_owned(),
    }
}

fn random_hex(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    let _ = crate::platform::random_bytes(&mut buffer);
    buffer.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn nonce() -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos()).unwrap_or_default();
    format!("{}-{}-{}", std::process::id(), nanos, random_hex(4))
}

fn atomic_write(path: &Path, content: &[u8]) -> Result<(), (&'static str, String)> {
    let directory = path.parent().ok_or_else(|| fail("配置路径没有父目录"))?;
    let name = path.file_name().and_then(|name| name.to_str()).ok_or_else(|| fail("配置文件名不合法"))?;
    let temp = directory.join(format!(".{name}.tmp-{}", nonce()));
    let result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&temp)?;
        file.write_all(content)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&temp);
        return Err(storage(error));
    }
    Ok(())
}

fn read_credentials(config: &Path) -> Result<(Option<Vec<u8>>, BTreeMap<String, String>), (&'static str, String)> {
    let Some(path) = credentials_path(config) else { return Ok((None, BTreeMap::new())); };
    match fs::read(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok((None, BTreeMap::new())),
        Err(_) => Err(fail("凭据文件无法读取，已拒绝保存以保护原有凭据")),
        Ok(bytes) => {
            let parsed: Value = serde_json::from_slice(&bytes)
                .map_err(|_| fail("凭据文件无法读取或解析，已拒绝保存以保护原有凭据"))?;
            let Some(object) = parsed.as_object() else {
                return Err(fail("凭据文件格式不合法，已拒绝保存以保护原有凭据"));
            };
            let mut values = BTreeMap::new();
            for (name, value) in object {
                if !ENV_NAME.is_match(name) || !value.is_string() {
                    return Err(fail("凭据文件格式不合法，已拒绝保存以保护原有凭据"));
                }
                values.insert(name.clone(), value.as_str().unwrap_or_default().to_owned());
            }
            Ok((Some(bytes), values))
        }
    }
}

fn env_name(profile: &str) -> String {
    let suffix: String = profile.chars().map(|ch| if ch.is_ascii_alphanumeric() { ch.to_ascii_uppercase() } else { '_' }).collect();
    format!("HARNESS_{suffix}_KEY")
}

fn validate_profile_document(document: &Value) -> Result<(), (&'static str, String)> {
    let profiles = document.get("profiles").and_then(Value::as_object).ok_or_else(|| fail("缺少 profiles"))?;
    if profiles.is_empty() { return Err(fail("至少需要一个模型供应商")); }
    let active = document.get("active").and_then(Value::as_str).ok_or_else(|| fail("缺少 active 模型供应商"))?;
    if !profiles.contains_key(active) { return Err(fail("active 供应商不存在")); }
    for (name, raw) in profiles {
        let profile = crate::config_validate::resolve_profile(document,name,raw)?;
        if !PROFILE_NAME.is_match(name) { return Err(fail("供应商名不合法")); }
        let Some(fields) = profile.as_object() else { return Err(fail("供应商配置须为对象")); };
        for field in ["provider_id", "base_url", "api", "model", "credential_ref", "system_prompt", "workspace"] {
            if !fields.get(field).is_some_and(Value::is_string) {
                return Err(fail(format!("供应商 {name} 缺少字符串 {field}")));
            }
        }
        if !fields.get("api").and_then(Value::as_str).is_some_and(|api| teamharness_agent_library::PROVIDER_APIS.contains(&api)) {
            return Err(fail("供应商协议须为 openai-responses 或 openai-chat-completions"));
        }
        let base = fields.get("base_url").and_then(Value::as_str).unwrap_or_default();
        if !HTTPS_URL.is_match(base) { return Err(fail("base_url 须为无凭据/查询参数的 HTTPS 地址")); }
        let credential = fields.get("credential_ref").and_then(Value::as_str).unwrap_or_default();
        if !(credential.starts_with("env:") && ENV_NAME.is_match(&credential[4..]))
            && credential != "auth_tokens:baizhi_api_key"
        {
            return Err(fail("credential_ref 必须是 env:变量名 或受支持的凭据引用"));
        }
        if let Some(effort) = fields.get("reasoning_effort") {
            if !effort.as_str().is_some_and(|value| REASONING_OPTIONS.contains(&value)) {
                return Err(fail("供应商默认思考强度不合法"));
            }
        }
    }
    Ok(())
}

fn profile_view(name: &str, profile: &Value) -> Value {
    let credential_ref = profile.get("credential_ref").and_then(Value::as_str).unwrap_or_default();
    let key_present = credential_ref.strip_prefix("env:")
        .and_then(|name| std::env::var(name).ok()).is_some_and(|value| !value.is_empty());
    json!({
        "name": name,
        "provider_id": profile.get("provider_id").cloned().unwrap_or(Value::Null),
        "model": profile.get("model").cloned().unwrap_or(Value::Null),
        "network": profile.get("network").and_then(Value::as_bool).unwrap_or(false),
        "base_url": profile.get("base_url").cloned().unwrap_or(Value::Null),
        "api": profile.get("api").cloned().unwrap_or_else(|| json!(teamharness_agent_library::DEFAULT_PROVIDER_API)),
        "credential_ref": credential_ref,
        "reasoning_effort": profile.get("reasoning_effort").and_then(Value::as_str).unwrap_or("default"),
        "reasoning_options": REASONING_OPTIONS,
        "key_present": key_present,
    })
}

pub fn view(config: &Path, editable: bool) -> Reply {
    let document = read_document(config)?;
    let harness = document.get("harness_system_prompt");
    let configured = harness.and_then(|value| match value {
        Value::String(text) => Some(text.as_str()),
        Value::Object(fields) => fields.get("prompt").and_then(Value::as_str),
        _ => None,
    });
    let (prompt, source, version) = match configured.filter(|prompt| !prompt.trim().is_empty()) {
        Some(prompt) => (prompt.to_owned(), harness.and_then(|value| value.get("source"))
            .and_then(Value::as_str).unwrap_or("config").to_owned(),
            harness.and_then(|value| value.get("version")).and_then(Value::as_u64).unwrap_or(0)),
        None => (DEFAULT_HARNESS_SYSTEM_PROMPT.to_owned(), "default".to_owned(), 0),
    };
    let profiles: Vec<Value> = document.get("profiles").and_then(Value::as_object)
        .map(|profiles| profiles.iter().map(|(name, profile)| { let resolved = crate::config_validate::resolve_profile(&document,name,profile).unwrap_or_else(|_| profile.clone()); let mut v = profile_view(name,&resolved); v["provider"] = profile.get("provider").cloned().unwrap_or_else(|| json!(name)); v["context_window"] = resolved["context_window"].clone(); v["max_output"] = resolved["max_output"].clone(); v }).collect())
        .unwrap_or_default();
    let available = policy::agent_default_tools(None);
    Ok(json!({
        "config_file": config.display().to_string(),
        "revision": revision(config),
        "system_prompt": {"prompt": prompt, "source": source, "version": version, "editable": editable},
        "profiles": profiles,
        "available_tools": available,
        "tool_catalog": operations::tool_catalog(),
        "active": document.get("active").cloned().unwrap_or(Value::Null),
        "agent_colors": agent_colors(&document),
        "skills": teamharness_agent_library::skills::catalog(&document),
    }))
}

fn update_profiles(document: &mut Value, profiles: &[Value], referenced: &BTreeSet<String>)
    -> Result<(BTreeMap<String, String>, Vec<String>), (&'static str, String)> {
    let old = document["profiles"].as_object().ok_or_else(|| fail("缺少 profiles"))?.clone();
    let mut providers = serde_json::Map::new();
    let mut models = serde_json::Map::new();
    let mut additions = BTreeMap::new();
    let mut envs = BTreeSet::new();
    for item in profiles {
        let key = item["name"].as_str().filter(|k| PROFILE_NAME.is_match(k)).ok_or_else(|| fail("供应商 ID 不合法"))?;
        let env = env_name(key);
        if !envs.insert(env.clone()) { return Err(fail("供应商 ID 或凭据变量重复")); }
        let previous = document["providers"].get(key).or_else(|| old.get(key).filter(|p| p.get("provider").is_none()));
        let url = item["base_url"].as_str().filter(|v| HTTPS_URL.is_match(v)).ok_or_else(|| fail("base_url 须为 HTTPS 地址"))?;
        let api = match item.get("api").or_else(|| previous.and_then(|provider| provider.get("api"))) {
            Some(value) => value.as_str().filter(|api| teamharness_agent_library::PROVIDER_APIS.contains(api))
                .ok_or_else(|| fail("供应商协议须为 openai-responses 或 openai-chat-completions"))?,
            None => teamharness_agent_library::DEFAULT_PROVIDER_API,
        };
        let secret = item["key"].as_str().unwrap_or("").trim();
        if secret.is_empty() && previous.and_then(|p| p["base_url"].as_str()) != Some(url) { return Err(fail("新增或更改地址必须重新填写 API Key")); }
        if !secret.is_empty() { additions.insert(env.clone(), secret.to_owned()); }
        providers.insert(key.into(), json!({"provider_id":item["provider_id"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or(key),"base_url":url,
          "api":api,"credential_ref":if secret.is_empty() { previous.unwrap()["credential_ref"].clone() } else { json!(format!("env:{env}")) },"network":item["network"].as_bool().unwrap_or(false)}));
        for entry in item["models"].as_array().ok_or_else(|| fail("models 须为数组"))? {
            if entry.get("api").is_some() { return Err(fail("协议须定义在供应商层")); }
            let name = entry["name"].as_str().filter(|v| PROFILE_NAME.is_match(v)).ok_or_else(|| fail("模型配置 ID 不合法"))?;
            if models.contains_key(name) { return Err(fail("模型配置 ID 重复")); }
            let mut model = old.get(name).or_else(|| old.values().next()).and_then(Value::as_object).cloned().unwrap_or_default();
            for field in ["provider_id","base_url","api","credential_ref","network"] { model.remove(field); }
            model.remove("tools");
            model.insert("provider".into(),json!(key));
            let id = entry["model"].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(|| fail("模型名不能为空"))?;
            model.insert("model".into(),json!(id));
            for field in ["context_window","max_output"] {
                let value = entry[field].as_u64().filter(|v| (1..=10_000_000).contains(v)).ok_or_else(|| fail(format!("{field} 须为正整数")))?;
                model.insert(field.into(),json!(value));
            }
            if model["max_output"].as_u64() > model["context_window"].as_u64() { return Err(fail("单次输出不能超过上下文窗口")); }
            model.insert("reasoning_effort".into(),entry["reasoning_effort"].clone());
            models.insert(name.into(), Value::Object(model));
        }
    }
    for name in old.keys() {
        if !models.contains_key(name) && (document["active"] == name.as_str() || referenced.contains(name)) { return Err(fail(format!("模型 {name} 仍在使用"))); }
    }
    document["profiles"] = Value::Object(models);
    document["providers"] = Value::Object(providers);
    let removals = vec![];
    Ok((additions, removals))
}

pub fn patch(config: &Path, body: &Value, referenced: &BTreeSet<String>, editable: bool) -> Reply {
    if !editable { return Err(fail("当前没有可写的部署配置")); }
    let Some(object) = body.as_object() else { return Err(fail("请求体必须是对象")); };
    if object.keys().any(|key| !HARNESS_FIELDS.contains(&key.as_str())) {
        return Err(fail("Harness 管理只接受 system_prompt、profiles、skills_root、agent_colors 与 expected_revision"));
    }
    let current_revision = revision(config);
    if let Some(expected) = object.get("expected_revision") {
        if !expected.as_str().is_some_and(|value| value == current_revision) {
            return Err(("conflict", "配置已被其它窗口修改，请重新读取后再保存".into()));
        }
    }
    let mut document = read_document(config)?;
    // UI 偏好按精确的 Agent ID 合并，清除单项不会覆盖别的成员。
    if let Some(changes) = object.get("agent_colors") {
        let changes = changes.as_object().ok_or_else(|| fail("agent_colors 须为以 Agent ID 为键的对象"))?;
        let mut colors = agent_colors(&document);
        for (id, hue) in changes {
            if !color_agent(id) || !(hue.is_null() || color_hue(hue)) {
                return Err(fail("主题色须使用合法 Agent ID，色相为 0–359 的整数或 null（恢复默认）"));
            }
            if hue.is_null() { colors.remove(id); } else { colors.insert(id.clone(), hue.clone()); }
        }
        document["agent_colors"] = Value::Object(colors);
    }
    if let Some(prompt) = object.get("system_prompt") {
        let Some(prompt) = prompt.as_str() else { return Err(fail("harness system prompt 须为字符串")); };
        if prompt.trim().is_empty() || prompt.encode_utf16().count() > 20_000 {
            return Err(fail("harness system prompt 须为 1–20000 字符"));
        }
        let version = document.get("harness_system_prompt").and_then(|value| value.get("version"))
            .and_then(Value::as_u64).unwrap_or(0) + 1;
        document["harness_system_prompt"] = json!({"prompt": prompt, "version": version, "source": "config"});
    }
    let mut credentials_change = None;
    if let Some(profiles) = object.get("profiles") {
        let Some(profiles) = profiles.as_array() else { return Err(fail("profiles 须为数组")); };
        let (old_bytes, credentials) = read_credentials(config)?;
        let (additions, removals) = update_profiles(&mut document, profiles, referenced)?;
        if !additions.is_empty() {
            document["credential_revision"] = json!(random_hex(16));
        }
        let mut updated = credentials.clone();
        for (name, value) in &additions { updated.insert(name.clone(), value.clone()); }
        for name in &removals { updated.remove(name); }
        let credentials_path = credentials_path(config).ok_or_else(|| fail("配置路径没有父目录"))?;
        credentials_change = Some((credentials_path, old_bytes, updated, additions, removals));
    }
    if let Some(value) = object.get("skills_root") {
        if value.is_null() {
            if let Some(fields) = document.as_object_mut() { fields.remove("skills_root"); }
        } else {
            let path = value.as_str().map(str::trim).map(PathBuf::from)
                .filter(|p| p.is_absolute() && fs::read_dir(p).is_ok())
                .ok_or_else(|| fail("skills_root 须为可读目录的绝对路径或 null"))?;
            document["skills_root"] = json!(path);
        }
    }
    validate_profile_document(&document)?;
    let text = format!("{}\n", serde_json::to_string_pretty(&document).map_err(storage)?);
    if let Some((path, old_bytes, updated, additions, removals)) = credentials_change {
        let credentials_text = format!("{}\n", serde_json::to_string_pretty(&updated).map_err(storage)?);
        if let Err(error) = atomic_write(&path, credentials_text.as_bytes()) {
            return Err(error);
        }
        if let Err(error) = atomic_write(config, text.as_bytes()) {
            // Restore credentials bytes so the old config never sees mismatched secrets.
            let restored = match old_bytes {
                Some(bytes) => atomic_write(&path, &bytes),
                None => fs::remove_file(&path).map_err(storage),
            };
            if restored.is_err() {
                return Err(fail("配置保存失败且凭据恢复失败，请核对部署配置与凭据文件后重试"));
            }
            return Err(error);
        }
        for (name, value) in additions {
            // SAFETY: config updates are serialized by the single-threaded serving loop.
            unsafe { std::env::set_var(name, value) };
        }
        for name in removals {
            await_remove_env(&name);
        }
    } else if let Err(error) = atomic_write(config, text.as_bytes()) {
        return Err(error);
    }
    view(config, true)
}

fn await_remove_env(name: &str) {
    // SAFETY: same single-threaded serving loop as set_var above.
    unsafe { std::env::remove_var(name) };
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (PathBuf, PathBuf, Value) {
        let nonce = nonce();
        let directory = std::env::temp_dir().join(format!("teamharness-harness-{nonce}"));
        fs::create_dir_all(&directory).unwrap();
        let config = directory.join("teamharness.json");
        let document = json!({
            "active": "record",
            "providers":{"record":{"provider_id":"fixture","base_url":"https://api.deepseek.com/v1","api":"openai-chat-completions","credential_ref":"env:HARNESS_RECORD_KEY","network":true}},
            "profiles":{"record":{"provider":"record","model":"deepseek-chat","system_prompt":"fixture system","workspace":".","tools":["read"]}}
        });
        fs::write(&config, serde_json::to_string_pretty(&document).unwrap()).unwrap();
        (directory, config, document)
    }

    #[test]
    fn agent_colors_merge_persist_and_clear_per_id() {
        let (directory, config, original) = fixture();
        let patch_colors = |changes: Value, before: &Value, editable| {
            patch(&config, &json!({"agent_colors":changes,"expected_revision":before["revision"]}),
                &BTreeSet::new(), editable)
        };
        let before = view(&config, true).unwrap();
        assert_eq!(before["agent_colors"], json!({}));
        assert!(patch_colors(json!({"Fuhua":0}), &before, false).is_err());
        let first = patch_colors(json!({"Fuhua":0}), &before, true).unwrap();
        assert_eq!(first["agent_colors"], json!({"Fuhua":0}));
        assert_eq!(patch_colors(json!({"Qianyin":359}), &before, true).unwrap_err().0, "conflict");
        let second = patch_colors(json!({"Qianyin":359}), &first, true).unwrap();
        assert_eq!(second["agent_colors"], json!({"Fuhua":0,"Qianyin":359}));
        assert_eq!(read_document(&config).unwrap()["agent_colors"], second["agent_colors"]);
        for invalid in [json!([]), json!({"Qianyin":360}), json!({"Qianyin":-1}),
            json!({"Qianyin":1.5}), json!({"Qianyin":"25"}), json!({"../Qianyin":25}),
            json!({"SYSTEM":25}), json!({"Fuhua":null,"Qianyin":360})] {
            assert!(patch_colors(invalid, &second, true).is_err());
        }
        assert_eq!(view(&config, true).unwrap()["revision"], second["revision"]);
        let reset = patch_colors(json!({"Fuhua":null}), &second, true).unwrap();
        assert_eq!(reset["agent_colors"], json!({"Qianyin":359}));
        assert_eq!(read_document(&config).unwrap()["profiles"], original["profiles"]);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn skills_catalog_uses_metadata_and_checks_each_load() {
        use teamharness_agent_library::{skills, parse_draft, legacy_record, Draft};
        let (directory, config, _) = fixture();
        let root = directory.join("skills");
        let child = root.join("sample");
        fs::create_dir_all(&child).unwrap();
        fs::write(child.join("SKILL.md"), "---\nname: sample\ndescription: >-\n  summary\n---\nprivate body").unwrap();
        #[cfg(unix)] {
            let linked = directory.join("linked");
            fs::create_dir(&linked).unwrap();
            fs::write(linked.join("SKILL.md"), "---\nname: linked\ndescription: link\n---\ntext").unwrap();
            std::os::unix::fs::symlink(&linked, root.join("linked")).unwrap();
            let bad = root.join("bad");
            fs::create_dir(&bad).unwrap();
            std::os::unix::fs::symlink(linked.join("SKILL.md"), bad.join("SKILL.md")).unwrap();
        }
        let save = |path: Value| patch(&config, &json!({"skills_root":path}), &BTreeSet::new(), true);
        assert!(save(json!("../oops")).is_err());
        let view = save(json!(root)).unwrap();
        assert!(!view.to_string().contains("private body"));
        assert!(view["skills"]["items"].as_array().unwrap().iter().any(|item| item["description"] == "summary"));
        #[cfg(unix)] {
            assert_eq!(view["skills"]["items"][0]["name"], "linked");
            assert_eq!(view["skills"]["invalid"], json!(["bad"]));
        }
        let draft = json!({"id":"A","profile":"record","prompt":"hi","skills":["sample"]});
        let Draft::Legacy(draft) = parse_draft(&draft).unwrap() else { panic!() };
        let version = legacy_record(&draft, 1);
        let doc = read_document(&config).unwrap();
        let load = |settings: Value, name| skills::load(&doc, &version, &settings, name);
        assert!(load(json!({}), "sample").unwrap().contains("private body"));
        assert!(load(json!({"skills":[]}), "sample").is_none());
        assert!(load(json!({"skills":["linked"]}), "linked").is_none());
        assert!(load(json!({}), "../sample").is_none());
        assert_eq!(save(Value::Null).unwrap()["skills"]["configured"], false);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn view_defaults_prompt_and_projects_policy_tool_catalog() {
        let (directory, config, _) = fixture();
        let value = view(&config, true).unwrap();
        assert_eq!(value["system_prompt"]["source"], "default");
        assert_eq!(value["system_prompt"]["editable"], true);
        assert_eq!(value["profiles"][0]["reasoning_effort"], "default");
        assert!(value["profiles"][0].get("tools").is_none());
        let available = value["available_tools"].as_array().unwrap();
        let catalog = value["tool_catalog"].as_array().unwrap();
        let mut available_names: Vec<_> = available.iter().map(|tool| tool.as_str().unwrap()).collect();
        let mut catalog_names: Vec<_> = catalog.iter().map(|entry| entry["name"].as_str().unwrap()).collect();
        let mut policy_names: Vec<_> = policy::REQUIRED_TOOLS.into_iter().chain(policy::OPTIONAL_TOOLS).collect();
        available_names.sort_unstable();
        catalog_names.sort_unstable();
        policy_names.sort_unstable();
        assert_eq!(available_names, policy_names);
        assert_eq!(catalog_names, policy_names);
        for entry in catalog {
            assert_eq!(entry["required"], policy::REQUIRED_TOOLS.contains(&entry["name"].as_str().unwrap()));
            assert!(!entry["description"].as_str().unwrap().trim().is_empty());
        }
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn patch_updates_prompt_and_provider_credentials_with_revision_guard() {
        let (directory, config, _) = fixture();
        let before = view(&config, true).unwrap();
        let changed = patch(&config, &json!({
            "system_prompt": "新的宏观规范", "expected_revision": before["revision"]
        }), &BTreeSet::new(), true).unwrap();
        assert_eq!(changed["system_prompt"]["prompt"], "新的宏观规范");
        assert_eq!(changed["system_prompt"]["version"], 1);
        let saved = patch(&config, &json!({
            "profiles": [{"name":"record", "provider_id":"fixture",
                "base_url":"https://api.deepseek.com/v1", "models":[{"name":"record","model":"deepseek-flash","context_window":32768,"max_output":4096,"reasoning_effort":"medium"},{"name":"secondary","model":"deepseek-chat","context_window":65536,"max_output":8192,"reasoning_effort":"low"}],
                "network":true, "key":"fixture-key-new"}],
            "expected_revision": changed["revision"]
        }), &BTreeSet::new(), true).unwrap();
        assert_eq!(saved["profiles"][0]["model"], "deepseek-flash");
        assert_eq!(saved["profiles"][1]["provider"], "record");
        assert_eq!(saved["profiles"][1]["context_window"], 65536);
        assert_eq!(saved["profiles"][1]["max_output"], 8192);
        assert_eq!(saved["profiles"][0]["api"], "openai-chat-completions");
        assert_eq!(saved["profiles"][1]["api"], "openai-chat-completions");
        assert_eq!(saved["profiles"][0]["reasoning_effort"], "medium");
        assert!(saved["profiles"][0].get("tools").is_none());
        let persisted: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
        assert!(persisted["profiles"]["record"].get("tools").is_none());
        assert_eq!(persisted["profiles"]["record"]["reasoning_effort"], "medium");
        let credentials: Value = serde_json::from_slice(
            &fs::read(directory.join("teamharness.credentials.json")).unwrap()).unwrap();
        assert_eq!(credentials["HARNESS_RECORD_KEY"], "fixture-key-new");
        assert_eq!(patch(&config, &json!({"system_prompt":"x", "expected_revision":"stale"}),
            &BTreeSet::new(), true).unwrap_err().0, "conflict");
        let referenced: BTreeSet<String> = ["record".to_owned()].into_iter().collect();
        assert!(patch(&config, &json!({"profiles":[]}), &referenced, true).is_err());
        unsafe { std::env::remove_var("HARNESS_RECORD_KEY"); }
        let _ = fs::remove_dir_all(directory);
    }
}
