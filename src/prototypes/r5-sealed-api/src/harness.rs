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
use std::env;
use std::fs::{self, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};
use teamharness_permission_policy as policy;

const HARNESS_FIELDS: [&str; 4] = ["system_prompt", "profiles", "pi_root", "expected_revision"];
const REASONING_OPTIONS: [&str; 6] = ["default", "off", "low", "medium", "high", "max"];
const DEFAULT_HARNESS_SYSTEM_PROMPT: &str = r#"【Harness 通用规范｜最高层，项目与 Agent 均不得覆盖】

## 一、团队工具怎么用
- broadcast_to_team：面向用户的发言必须用 audience=user；给队友共享用 audience=team。两者都不会唤醒队友。普通模型正文不会显示给用户。
- send_message_to_team_member / reply_message：点对点异步送达；发送或回复后继续本轮工作，空闲收件人会被唤醒，忙碌者下一模型轮读取。
- team_task / team_event：任务只能由用户原语 /new_task、/satisfy_task 创建和结项；任务状态不受事项结项影响。
- satisfy_item / review_item：自己申请结项的事项必须由另一名成员带证据核查，申请人与核查人不得相同。
- view：按倒排索引检索事项与记录；需要展开的细节写进事项或记录，不要用长回复刷屏。
- handoff：需要用户裁决时，先用 broadcast_to_team（audience=user）说明要裁决的内容，再交还控制权。不要用于普通进度汇报。
- stop_working：无事可做时成功调用即可结束，无需文字回复。

## 二、协作纪律
- 队友地位平等，可以反驳、辩论；结论必须带证据（工作区路径、记录 ID、输出）。
- 队伍成员由用户增删；不要假设未列出的成员存在。
- 用户 @ 提及是定向信号：被点名时优先回应；未被点名且没有实质补充时不要抢答。
- 用户明确要求「只回复某内容」或「只做某件事」时严格遵守，不要扩展范围。

## 三、事实与安全
- 不臆造：不确定的事实先查证（读文件、检索、问队友）；查不到就说不知道，不要给看似合理的假答案。
- 任何凭据、令牌都不许写进聊天正文、事项或文件；需要引用时写「见环境变量/配置」，不要复制明文。
- 越界即停：遇到需要写工作区、执行命令、访问网络等未授权操作，先向用户说明并请求，不要绕过。

## 四、表达
- 面向用户的输出默认使用用户当前使用的语言（中文用户用中文）。"#;

static ENV_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z_][A-Z0-9_]*$").unwrap());
static PROFILE_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,32}$").unwrap());
static HTTPS_URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^https://[^\s/]+(/[^\s]*)?$").unwrap());

/// Pi 模块根需要的三个模块（`pi.mjs` 运行时同样按这三个名字解析）。
const PI_MODULES: [&str; 3] = ["pi-coding-agent", "pi-agent-core", "pi-ai"];
const PI_MODULE_VERSION: &str = "1.7.0";

/// 某个目录作为 Pi 模块根时的缺口；空表示可用。
fn pi_root_gaps(root: &Path) -> Vec<String> {
    PI_MODULES.iter().filter_map(|name| {
        let manifest = root.join(name).join("package.json");
        let Ok(bytes) = fs::read(&manifest) else { return Some(format!("{name}（缺 package.json）")); };
        let Ok(document) = serde_json::from_slice::<Value>(&bytes) else {
            return Some(format!("{name}（package.json 无法解析）"));
        };
        let version = document.get("version").and_then(Value::as_str).unwrap_or("");
        (version != PI_MODULE_VERSION).then(|| format!("{name}（版本 {version}，需 {PI_MODULE_VERSION}）"))
    }).collect()
}

fn home_directory() -> Option<PathBuf> {
    env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")).map(PathBuf::from)
}

/// 探测顺序：环境变量 → 仓库 `var/pi` → npm 全局（macOS/Linux）→ `%APPDATA%\npm`（Windows）。
/// 同一来源既查平铺布局，也查 `pi-coding-agent` 自带 `node_modules` 的嵌套布局。
fn pi_root_candidates(config: &Path) -> Vec<(&'static str, PathBuf)> {
    let mut candidates: Vec<(&'static str, PathBuf)> = Vec::new();
    if let Some(value) = env::var_os("PI_MODULES_ROOT") {
        candidates.push(("环境变量 PI_MODULES_ROOT", PathBuf::from(value)));
    }
    if let Some(repository) = config.parent().and_then(Path::parent) {
        candidates.push(("仓库 var/pi", repository.join("var/pi/node_modules/@earendil-works")));
    }
    let mut bases: Vec<(&'static str, PathBuf)> = Vec::new();
    if let Some(home) = home_directory() {
        bases.push(("npm 全局 ~/.npm-global", home.join(".npm-global/lib/node_modules/@earendil-works")));
    }
    bases.push(("npm 全局 /usr/local/lib", PathBuf::from("/usr/local/lib/node_modules/@earendil-works")));
    if let Some(appdata) = env::var_os("APPDATA") {
        bases.push(("Windows %APPDATA%\\npm", PathBuf::from(appdata).join("npm/node_modules/@earendil-works")));
    }
    for (label, base) in bases {
        candidates.push((label, base.clone()));
        candidates.push((label, base.join("pi-coding-agent/node_modules/@earendil-works")));
    }
    candidates
}

fn pi_root_view(config: &Path, document: &Value) -> Value {
    let configured = document.get("pi_root").and_then(Value::as_str).map(str::trim)
        .filter(|value| !value.is_empty()).map(str::to_owned);
    let candidates: Vec<Value> = pi_root_candidates(config).into_iter().filter_map(|(label, path)| {
        if !path.is_dir() { return None; }
        let gaps = pi_root_gaps(&path);
        Some(json!({"label": label, "path": path.display().to_string(),
            "complete": gaps.is_empty(), "missing": gaps}))
    }).collect();
    let detected = candidates.iter().find(|candidate| candidate["complete"] == json!(true))
        .and_then(|candidate| candidate["path"].as_str()).map(str::to_owned);
    let value = configured.clone().or_else(|| detected.clone());
    let gaps: Vec<String> = value.as_deref().map(|path| pi_root_gaps(Path::new(path))).unwrap_or_default();
    json!({
        "value": value,
        "source": if configured.is_some() { "config" } else if detected.is_some() { "detected" } else { "unset" },
        "detected": detected,
        "valid": value.is_some() && gaps.is_empty(),
        "missing": gaps,
        "candidates": candidates,
    })
}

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
    for (name, profile) in profiles {
        if !PROFILE_NAME.is_match(name) { return Err(fail("供应商名不合法")); }
        let Some(fields) = profile.as_object() else { return Err(fail("供应商配置须为对象")); };
        for field in ["provider_id", "base_url", "api", "model", "credential_ref", "system_prompt", "workspace"] {
            if !fields.get(field).is_some_and(Value::is_string) {
                return Err(fail(format!("供应商 {name} 缺少字符串 {field}")));
            }
        }
        if fields.get("api").and_then(Value::as_str) != Some("openai-chat-completions") {
            return Err(fail("供应商协议必须是 openai-chat-completions"));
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
        .map(|profiles| profiles.iter().map(|(name, profile)| profile_view(name, profile)).collect())
        .unwrap_or_default();
    let mut available: Vec<String> = policy::REQUIRED_TOOLS.iter().map(|tool| (*tool).to_owned()).collect();
    available.extend(policy::OPTIONAL_TOOLS.iter().map(|tool| (*tool).to_owned()));
    Ok(json!({
        "config_file": config.display().to_string(),
        "revision": revision(config),
        "system_prompt": {"prompt": prompt, "source": source, "version": version, "editable": editable},
        "profiles": profiles,
        "available_tools": available,
        "tool_catalog": operations::tool_catalog(),
        "active": document.get("active").cloned().unwrap_or(Value::Null),
        "pi_root": pi_root_view(config, &document),
    }))
}

fn update_profiles(document: &mut Value, profiles: &[Value], referenced: &BTreeSet<String>)
    -> Result<(BTreeMap<String, String>, Vec<String>), (&'static str, String)> {
    let existing_profiles = document.get("profiles").and_then(Value::as_object)
        .ok_or_else(|| fail("配置缺少 profiles"))?.clone();
    let template = existing_profiles.values().next().cloned().ok_or_else(|| fail("至少需要一个模型供应商"))?;
    let mut derived = BTreeMap::new();
    let mut next = existing_profiles.clone();
    let mut additions = BTreeMap::new();
    let mut keep = BTreeSet::new();
    for profile in profiles {
        let Some(fields) = profile.as_object() else { return Err(fail("供应商配置须为对象")); };
        let name = fields.get("name").and_then(Value::as_str).filter(|name| PROFILE_NAME.is_match(name))
            .ok_or_else(|| fail("供应商名须为 1–32 位字母、数字、下划线或连字符"))?;
        if derived.insert(env_name(name), name.to_owned()).is_some() {
            return Err(fail(format!("供应商名 {name} 派生出的凭据变量名重复")));
        }
        keep.insert(name.to_owned());
        let base_url = fields.get("base_url").and_then(Value::as_str).map(str::trim)
            .filter(|value| HTTPS_URL.is_match(value)).ok_or_else(|| fail("base_url 须为 HTTPS 地址"))?;
        let model = fields.get("model").and_then(Value::as_str).map(str::trim)
            .filter(|value| !value.is_empty()).ok_or_else(|| fail("模型名不能为空"))?;
        let existing = existing_profiles.get(name);
        let is_new = existing.is_none();
        let base = existing.cloned().unwrap_or_else(|| template.clone());
        let provider = fields.get("provider_id").and_then(Value::as_str).map(str::trim)
            .filter(|value| !value.is_empty()).map(str::to_owned)
            .or_else(|| base.get("provider_id").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| "custom".to_owned());
        let key = fields.get("key").and_then(Value::as_str).map(str::trim).unwrap_or("");
        let credential_env = env_name(name);
        if is_new && key.is_empty() { return Err(fail(format!("新增供应商 {name} 必须填写 API Key"))); }
        if existing.is_some_and(|existing| existing.get("base_url").and_then(Value::as_str) != Some(base_url))
            && key.is_empty()
        {
            return Err(fail(format!("供应商 {name} 的 base_url 变更后必须重新填写 API Key（旧密钥不可发往新主机）")));
        }
        if !key.is_empty() { additions.insert(credential_env.clone(), key.to_owned()); }
        let credential_ref = if key.is_empty() {
            existing.and_then(|value| value.get("credential_ref")).and_then(Value::as_str)
                .map(str::to_owned).unwrap_or_else(|| format!("env:{credential_env}"))
        } else {
            format!("env:{credential_env}")
        };
        let reasoning = match fields.get("reasoning_effort") {
            Some(Value::String(value)) if REASONING_OPTIONS.contains(&value.as_str()) => value.clone(),
            Some(_) => return Err(fail(format!("供应商 {name} 的默认思考强度不被该模型支持"))),
            None => base.get("reasoning_effort").and_then(Value::as_str).unwrap_or("default").to_owned(),
        };
        let mut next_profile = base.as_object().cloned().unwrap_or_default();
        next_profile.remove("tools");
        next_profile.insert("provider_id".into(), json!(provider));
        next_profile.insert("base_url".into(), json!(base_url));
        next_profile.insert("api".into(), json!("openai-chat-completions"));
        next_profile.insert("model".into(), json!(model));
        next_profile.insert("credential_ref".into(), json!(credential_ref));
        next_profile.insert("reasoning_effort".into(), json!(reasoning));
        next_profile.insert("network".into(), json!(fields.get("network").and_then(Value::as_bool)
            .unwrap_or_else(|| base.get("network").and_then(Value::as_bool).unwrap_or(false))));
        next.insert(name.to_owned(), Value::Object(next_profile));
    }
    let active = document.get("active").and_then(Value::as_str).unwrap_or_default().to_owned();
    let mut removals = Vec::new();
    for name in existing_profiles.keys() {
        if keep.contains(name) { continue; }
        if name == &active { return Err(fail(format!("不能删除当前使用的供应商: {name}"))); }
        if referenced.contains(name) { return Err(fail(format!("供应商 {name} 仍被 Agent 库的版本引用，请先改绑再删除"))); }
        next.remove(name);
        removals.push(env_name(name));
    }
    document["profiles"] = Value::Object(next);
    Ok((additions, removals))
}

pub fn patch(config: &Path, body: &Value, referenced: &BTreeSet<String>, editable: bool) -> Reply {
    if !editable { return Err(fail("当前没有可写的部署配置")); }
    let Some(object) = body.as_object() else { return Err(fail("请求体必须是对象")); };
    if object.keys().any(|key| !HARNESS_FIELDS.contains(&key.as_str())) {
        return Err(fail("Harness 管理只接受 system_prompt、profiles、pi_root 与 expected_revision"));
    }
    let current_revision = revision(config);
    if let Some(expected) = object.get("expected_revision") {
        if !expected.as_str().is_some_and(|value| value == current_revision) {
            return Err(("conflict", "配置已被其它窗口修改，请重新读取后再保存".into()));
        }
    }
    let mut document = read_document(config)?;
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
    if let Some(value) = object.get("pi_root") {
        let raw = value.as_str().map(str::trim).filter(|value| !value.is_empty());
        match (value, raw) {
            (Value::Null, _) | (Value::String(_), None) => {
                if let Some(fields) = document.as_object_mut() { fields.remove("pi_root"); }
            }
            (Value::String(_), Some(path)) => {
                let directory = PathBuf::from(path);
                if !directory.is_dir() {
                    return Err(fail(format!("Pi 模块根必须是已有目录：{path}")));
                }
                let gaps = pi_root_gaps(&directory);
                if !gaps.is_empty() {
                    return Err(fail(format!("Pi 模块根缺少必需模块：{}", gaps.join("、"))));
                }
                document["pi_root"] = json!(directory.display().to_string());
            }
            (_, _) => return Err(fail("pi_root 须为字符串路径，或传 null 清空")),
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
            "profiles": {"record": {
                "provider_id": "fixture", "base_url": "https://api.deepseek.com/v1",
                "api": "openai-chat-completions", "model": "deepseek-chat",
                "credential_ref": "env:HARNESS_RECORD_KEY", "system_prompt": "fixture system",
                "workspace": ".", "network": true, "tools": ["read"]
            }}
        });
        fs::write(&config, serde_json::to_string_pretty(&document).unwrap()).unwrap();
        (directory, config, document)
    }

    #[test]
    fn view_defaults_prompt_and_hides_provider_tools() {
        let (directory, config, _) = fixture();
        let value = view(&config, true).unwrap();
        assert_eq!(value["system_prompt"]["source"], "default");
        assert_eq!(value["system_prompt"]["editable"], true);
        assert_eq!(value["profiles"][0]["reasoning_effort"], "default");
        assert!(value["profiles"][0].get("tools").is_none());
        assert_eq!(value["tool_catalog"].as_array().unwrap().len(), 14);
        assert_eq!(value["available_tools"].as_array().unwrap().len(), 14);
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
                "base_url":"https://api.deepseek.com/v1", "model":"deepseek-flash",
                "network":true, "reasoning_effort":"medium", "key":"fixture-key-new"}],
            "expected_revision": changed["revision"]
        }), &BTreeSet::new(), true).unwrap();
        assert_eq!(saved["profiles"][0]["model"], "deepseek-flash");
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
