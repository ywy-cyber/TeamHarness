//! P4：Agent 库记录 schema 的唯一实现。
//!
//! 记录分两种形状：
//! - 新格式（canonical）：`{id, version, personal_prompt, model, profile, tools?, created_at}`
//! - 旧格式（legacy）：`{id, version, profile, prompt}`
//!
//! 写侧 `parse_draft` 做**显式白名单**（未知字段按名字拒绝），`validate_credential_ref`
//! 是凭据明文被拒绝的地方；读侧 `project` 把旧格式投影成新形状，`sort_records` 按
//! 数值版本号排序（不依赖 SQLite 的 key 字典序）；`resolve_version` 只产出新建或幂等
//! 重放，同版本不同内容返回显式冲突。
//!
//! 本 crate 不碰数据库、不读凭据、不联网；宿主负责事务、计数器与落盘。

use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
pub mod skills;

pub const MAX_ID_CHARS: usize = 64;
pub const MAX_PROMPT_UTF16: usize = 10_000;
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
pub const DEFAULT_PROVIDER_API: &str = "openai-responses";
pub const PROVIDER_APIS: [&str; 2] = [DEFAULT_PROVIDER_API, "openai-chat-completions"];
pub const BAIZHI_ENDPOINT: &str = "https://ai-api-gateway.app.baizhi.cloud/api/openai";
pub const BAIZHI_REFERENCE: &str = "auth_tokens:baizhi_api_key";

const LEGACY_ALLOWED: [&str; 5] = ["id", "profile", "prompt", "tools", "skills"];
const OPTIONAL_TOOLS: [&str; 4] = ["read", "write", "edit", "bash"];
const CANONICAL_FIELDS: [&str; 7] = ["id", "version", "personal_prompt", "model", "profile", "tools", "skills"];
const MODEL_FIELDS: [&str; 6] = ["provider_id", "base_url", "api", "credential_ref", "network", "name"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SchemaError {
    /// 校验失败；HTTP 侧以 `agent_library` 返回。
    AgentLibrary(String),
    /// 凭据引用不合法；HTTP 侧以 `credential` 返回。
    Credential(String),
}

impl SchemaError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::AgentLibrary(_) => "agent_library",
            Self::Credential(_) => "credential",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::AgentLibrary(message) | Self::Credential(message) => message,
        }
    }

    /// 宿主控制帧里的错误文本格式，与 team-runtime-host 既有 `code:message` 约定一致。
    pub fn render(&self) -> String {
        format!("{}:{}", self.code(), self.message())
    }
}

fn invalid(message: impl Into<String>) -> SchemaError {
    SchemaError::AgentLibrary(message.into())
}

fn unknown_field(field: &str) -> SchemaError {
    invalid(format!("未知字段: {field}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Model {
    pub provider_id: String,
    pub base_url: String,
    pub api: String,
    pub credential_ref: String,
    pub network: bool,
    /// 可选的模型名；沿用 profile 的 `model` 字段语义，缺省时由消费方继承基座 profile。
    pub name: Option<String>,
}

impl Model {
    pub fn to_json(&self) -> Value {
        let mut object = Map::new();
        object.insert("provider_id".into(), json!(self.provider_id));
        object.insert("base_url".into(), json!(self.base_url));
        object.insert("api".into(), json!(self.api));
        object.insert("credential_ref".into(), json!(self.credential_ref));
        object.insert("network".into(), json!(self.network));
        if let Some(name) = &self.name {
            object.insert("name".into(), json!(name));
        }
        Value::Object(object)
    }

    /// 从 profile 配置投影模型；配置里多出的 system_prompt/tools 等字段不属于模型，忽略。
    fn from_settings(settings: &Map<String, Value>) -> Result<Self, SchemaError> {
        let text = |field: &str| settings.get(field).and_then(Value::as_str)
            .filter(|value| !value.is_empty()).map(str::to_owned)
            .ok_or_else(|| invalid(format!("模型 profile 缺少非空字符串 {field}")));
        let network = settings.get("network").and_then(Value::as_bool)
            .ok_or_else(|| invalid("模型 profile 缺少布尔 network"))?;
        let model = Self {
            provider_id: text("provider_id")?,
            base_url: text("base_url")?,
            api: text("api")?,
            credential_ref: text("credential_ref")?,
            network,
            name: settings.get("model").and_then(Value::as_str)
                .filter(|value| !value.is_empty()).map(str::to_owned),
        };
        model.validate()?;
        Ok(model)
    }

    fn validate(&self) -> Result<(), SchemaError> {
        if self.provider_id.is_empty() {
            return Err(invalid("model.provider_id 不能为空"));
        }
        if !PROVIDER_APIS.contains(&self.api.as_str()) {
            return Err(invalid("model.api 仅支持 openai-responses 或 openai-chat-completions"));
        }
        validate_base_url(&self.base_url)?;
        validate_credential_ref(self)
    }
}

/// 凭据只接受引用：`env:变量名`，或百智云官方端点专用的 `auth_tokens:baizhi_api_key`。
///
/// **明文（任何不以 `env:` 开头、或与 provider/base_url 不匹配的 `auth_tokens:` 引用）
/// 在这里被显式拒绝**，错误码为 `credential`。宿主在写库前调用本函数，记录里不会出现明文。
pub fn validate_credential_ref(model: &Model) -> Result<(), SchemaError> {
    let credential = model.credential_ref.as_str();
    if env_reference(credential) {
        return Ok(());
    }
    if credential == BAIZHI_REFERENCE
        && model.provider_id == "baizhi"
        && model.base_url.trim_end_matches('/') == BAIZHI_ENDPOINT
    {
        return Ok(());
    }
    Err(SchemaError::Credential(
        "凭据须引用 env:变量名，或使用百智云官方端点专用的 auth_tokens 引用".into(),
    ))
}

fn env_reference(value: &str) -> bool {
    let Some(name) = value.strip_prefix("env:") else { return false };
    let mut bytes = name.bytes();
    matches!(bytes.next(), Some(b'A'..=b'Z'))
        && bytes.all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
}

fn validate_base_url(value: &str) -> Result<(), SchemaError> {
    let Some(rest) = value.strip_prefix("https://") else {
        return Err(invalid("model.base_url 必须是 HTTPS URL"));
    };
    if rest.is_empty() || rest.starts_with('/') || value.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return Err(invalid("model.base_url 必须是 HTTPS URL"));
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    let tail = &rest[end..];
    if authority.is_empty() || authority.contains('@') || tail.contains('?') || tail.contains('#') {
        return Err(invalid("model.base_url 不得包含凭据、查询参数或片段"));
    }
    Ok(())
}

fn valid_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (1..=MAX_ID_CHARS).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn prompt_length(value: &str) -> usize {
    value.encode_utf16().count()
}

/// JS `String.prototype.trim` 的空判定；沿用旧写入口的 BOM/空格语义。
fn prompt_blank(value: &str) -> bool {
    value.trim_matches(|ch: char| ch == '\u{feff}' || (ch != '\u{85}' && ch.is_whitespace())).is_empty()
}

fn id_field(fields: &Map<String, Value>) -> Result<String, SchemaError> {
    let id = fields.get("id").and_then(Value::as_str)
        .ok_or_else(|| invalid("需要合法 id"))?;
    if !valid_id(id) {
        return Err(invalid("需要合法 id"));
    }
    Ok(id.to_owned())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyDraft {
    pub id: String,
    pub profile: String,
    pub prompt: String,
    pub tools: Option<Vec<String>>,
    pub skills: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalDraft {
    pub id: String,
    pub version: Option<i64>,
    pub personal_prompt: String,
    pub model: Model,
    pub profile: Option<String>,
    pub tools: Option<Vec<String>>,
    pub skills: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Draft {
    Legacy(LegacyDraft),
    Canonical(CanonicalDraft),
}

impl Draft {
    pub fn id(&self) -> &str {
        match self {
            Self::Legacy(draft) => &draft.id,
            Self::Canonical(draft) => &draft.id,
        }
    }

    pub fn version(&self) -> Option<i64> {
        match self {
            Self::Legacy(_) => None,
            Self::Canonical(draft) => draft.version,
        }
    }
}

/// 显式白名单解析：先认出旧三字段，再按新格式逐字段校验；任何未知字段按名字拒绝。
pub fn parse_draft(value: &Value) -> Result<Draft, SchemaError> {
    let fields = value.as_object().ok_or_else(|| invalid("请求须为对象"))?;
    let keys: BTreeSet<&str> = fields.keys().map(String::as_str).collect();
    if keys.contains("prompt") {
        if keys.iter().all(|key| LEGACY_ALLOWED.contains(key)) {
            return parse_legacy(fields);
        }
        return Err(invalid("需要合法 id、非空 prompt 和可选的 tools"));
    }
    for key in &keys {
        if !CANONICAL_FIELDS.contains(key) {
            return Err(unknown_field(key));
        }
    }
    parse_canonical(fields)
}

fn parse_legacy(fields: &Map<String, Value>) -> Result<Draft, SchemaError> {
    // 旧写入口对所有字段错误共用这一条文案，保持既有 Node 响应逐字兼容。
    let bundled = || invalid("需要合法 id 和不超过 10000 字符的非空 prompt");
    let id = fields.get("id").and_then(Value::as_str).filter(|id| valid_id(id)).ok_or_else(bundled)?;
    let prompt = fields.get("prompt").and_then(Value::as_str)
        .filter(|prompt| !prompt_blank(prompt) && prompt_length(prompt) <= MAX_PROMPT_UTF16)
        .ok_or_else(bundled)?;
    // 旧 Node 实现先过一次字段断言，再调 profile()；profile 类型错误因此报“模型 profile 不存在”。
    let profile = match fields.get("profile") {
        Some(Value::String(profile)) => profile.clone(),
        _ => return Err(invalid("模型 profile 不存在")),
    };
    let tools = match fields.get("tools") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_optional_tools(value)?),
    };
    Ok(Draft::Legacy(LegacyDraft { id: id.to_owned(), profile, prompt: prompt.to_owned(), tools, skills: fields.get("skills").map(skills::parse).transpose()? }))
}

fn parse_optional_tools(value: &Value) -> Result<Vec<String>, SchemaError> {
    let message = "默认工具须为已注册可选工具的无重复列表";
    let tools = value.as_array().ok_or_else(|| invalid(message))?;
    let mut seen = BTreeSet::new();
    for tool in tools {
        let name = tool.as_str().filter(|name| OPTIONAL_TOOLS.contains(name))
            .ok_or_else(|| invalid(message))?;
        if !seen.insert(name) { return Err(invalid(message)); }
    }
    Ok(tools.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

fn parse_canonical(fields: &Map<String, Value>) -> Result<Draft, SchemaError> {
    let id = id_field(fields)?;
    let personal_prompt = fields.get("personal_prompt").and_then(Value::as_str)
        .filter(|prompt| prompt_length(prompt) <= MAX_PROMPT_UTF16)
        .ok_or_else(|| invalid("需要不超过 10000 字符的 personal_prompt"))?;
    let model = fields.get("model").ok_or_else(|| invalid("缺少 model 对象"))?;
    let model = parse_model(model)?;
    let version = match fields.get("version") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_i64()
            .filter(|version| (1..=MAX_SAFE_INTEGER).contains(version))
            .ok_or_else(|| invalid("version 须为 1 到 9007199254740991 的整数"))?),
    };
    let profile = match fields.get("profile") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_str().filter(|profile| !profile.is_empty())
            .ok_or_else(|| invalid("profile 须为非空字符串"))?.to_owned()),
    };
    let tools = match fields.get("tools") {
        None | Some(Value::Null) => None,
        Some(value) => {
            let tools = value.as_array().ok_or_else(|| invalid("tools 须为字符串数组"))?;
            let mut seen = BTreeSet::new();
            for tool in tools {
                let name = tool.as_str().filter(|name| !name.is_empty())
                    .ok_or_else(|| invalid("tools 须为非空字符串"))?;
                if !seen.insert(name) {
                    return Err(invalid("tools 不得重复"));
                }
            }
            Some(tools.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        }
    };
    Ok(Draft::Canonical(CanonicalDraft { id, version, personal_prompt: personal_prompt.to_owned(),
        model, profile, tools, skills: fields.get("skills").map(skills::parse).transpose()? }))
}

/// 模型对象的显式白名单（`provider_id` / `base_url` / `api` / `credential_ref` / `network`，
/// 可选 `name`）；未知键按名字拒绝，凭据在 `validate_credential_ref` 处判引用/明文。
pub fn parse_model(value: &Value) -> Result<Model, SchemaError> {
    let fields = value.as_object().ok_or_else(|| invalid("model 须为对象"))?;
    for key in fields.keys() {
        if !MODEL_FIELDS.contains(&key.as_str()) {
            return Err(invalid(format!("model 未知字段: {key}")));
        }
    }
    let text = |field: &str| fields.get(field).and_then(Value::as_str)
        .filter(|value| !value.is_empty()).map(str::to_owned)
        .ok_or_else(|| invalid(format!("model 缺少非空字符串 {field}")));
    let network = fields.get("network").and_then(Value::as_bool)
        .ok_or_else(|| invalid("model.network 须为布尔值"))?;
    let name = match fields.get("name") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_str().filter(|name| !name.is_empty())
            .ok_or_else(|| invalid("model.name 须为非空字符串"))?.to_owned()),
    };
    let model = Model {
        provider_id: text("provider_id")?,
        base_url: text("base_url")?,
        api: text("api")?,
        credential_ref: text("credential_ref")?,
        network,
        name,
    };
    model.validate()?;
    Ok(model)
}

/// 旧格式记录：保持原来的四字段形状，旧读侧与既有测试无需改动。
pub fn legacy_record(draft: &LegacyDraft, version: i64) -> Value {
    let mut record = json!({"id":draft.id, "version":version, "profile":draft.profile, "prompt":draft.prompt});
    if let Some(tools) = &draft.tools {
        record["tools"] = json!(tools);
    }
    if let Some(names) = &draft.skills { record["skills"] = json!(names); }
    record
}

/// 新格式记录：prompt + 自带模型配置 + 时间戳；`profile` 是工具策略的基座 lineage。
pub fn canonical_record(draft: &CanonicalDraft, version: i64, profile: &str, created_at: i64) -> Value {
    let mut record = Map::new();
    record.insert("id".into(), json!(draft.id));
    record.insert("version".into(), json!(version));
    record.insert("personal_prompt".into(), json!(draft.personal_prompt));
    record.insert("model".into(), draft.model.to_json());
    record.insert("profile".into(), json!(profile));
    if let Some(tools) = &draft.tools {
        record.insert("tools".into(), json!(tools));
    }
    if let Some(names) = &draft.skills { record.insert("skills".into(), json!(names)); }
    record.insert("created_at".into(), json!(created_at));
    Value::Object(record)
}

/// 读侧投影：旧 `{profile,prompt}` 记录补出 `personal_prompt` 与从 profiles 解析的 `model`。
///
/// `profiles` 是 `fixture-config.json` 的 `profiles` 对象。profile 不存在时 `model` 为
/// `null`（记录仍可列出，消费方按自己的错误策略处理），不把整个列表读挂掉。
pub fn project(record: &Value, profiles: &Value) -> Result<Value, SchemaError> {
    let fields = record.as_object().ok_or_else(|| invalid("Agent 记录须为对象"))?;
    let id = fields.get("id").and_then(Value::as_str)
        .ok_or_else(|| invalid("Agent 记录缺少 id"))?;
    let version = fields.get("version").and_then(Value::as_i64)
        .filter(|version| (1..=MAX_SAFE_INTEGER).contains(version))
        .ok_or_else(|| invalid("Agent 记录缺少合法 version"))?;
    let (personal_prompt, model) = if let Some(prompt) = fields.get("personal_prompt").and_then(Value::as_str) {
        let model = match fields.get("model") {
            None | Some(Value::Null) => None,
            Some(value) => Some(parse_model(value)?),
        };
        (prompt.to_owned(), model)
    } else {
        let prompt = fields.get("prompt").and_then(Value::as_str)
            .ok_or_else(|| invalid("Agent 记录缺少 personal_prompt 或 prompt"))?;
        let profile = fields.get("profile").and_then(Value::as_str)
            .ok_or_else(|| invalid("旧 Agent 记录缺少 profile"))?;
        let model = profiles.get(profile).and_then(Value::as_object)
            .map(Model::from_settings).transpose()?;
        (prompt.to_owned(), model)
    };
    let mut projected = Map::new();
    projected.insert("id".into(), json!(id));
    projected.insert("version".into(), json!(version));
    projected.insert("personal_prompt".into(), json!(personal_prompt));
    projected.insert("model".into(), model.map_or(Value::Null, |model| model.to_json()));
    if let Some(profile) = fields.get("profile").filter(|value| !value.is_null()) {
        projected.insert("profile".into(), profile.clone());
    }
    if let Some(tools) = fields.get("tools").filter(|value| !value.is_null()) {
        projected.insert("tools".into(), tools.clone());
    }
    if let Some(names) = fields.get("skills") { projected.insert("skills".into(), names.clone()); }
    projected.insert("created_at".into(),
        fields.get("created_at").filter(|value| !value.is_null()).cloned().unwrap_or(Value::Null));
    Ok(Value::Object(projected))
}

/// 排序键：先 id，再数值版本号；同键时用完整记录文本做确定性兜底。
pub fn sort_records(records: &mut [Value]) {
    records.sort_by(|left, right| version_key(left).cmp(&version_key(right)));
}

pub fn version_key(record: &Value) -> (String, i64, String) {
    let id = record.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
    let version = record.get("version").and_then(Value::as_i64).unwrap_or_default();
    (id, version, record.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolution {
    /// 新版本，调用方负责写入。
    Create(i64),
    /// 同版本同内容的重放：返回原记录，不覆盖。
    Replay(Value),
}

/// 版本决策：`counter` 是已提交的最大版本；`requested` 是调用方显式版本。
///
/// - 未显式给版本：只新建 `counter+1`。
/// - 显式版本且记录已存在：内容相同 -> 幂等重放；不同 -> 显式冲突。
/// - 显式版本且记录不存在：必须是 `counter+1`，否则拒绝（不允许跳号或回填）。
pub fn resolve_version(
    counter: i64, requested: Option<i64>, existing: Option<&Value>, intended: &Value,
) -> Result<Resolution, SchemaError> {
    let counter = counter.max(0);
    let expected = counter.checked_add(1)
        .filter(|version| *version <= MAX_SAFE_INTEGER)
        .ok_or_else(|| invalid("Agent 版本计数超出安全整数"))?;
    match requested {
        None => Ok(Resolution::Create(expected)),
        Some(version) => {
            if let Some(record) = existing {
                if record_identity(record) == record_identity(intended) {
                    return Ok(Resolution::Replay(record.clone()));
                }
                return Err(invalid(format!("Agent 版本 {version} 已存在且内容不同，拒绝覆盖")));
            }
            if version != expected {
                return Err(invalid(format!("新版本必须为 {expected}，不能写 {version}")));
            }
            Ok(Resolution::Create(version))
        }
    }
}

/// 重放比较忽略服务端生成的 `created_at`；其余字段必须逐字一致。
pub fn record_identity(record: &Value) -> Value {
    let mut fields = record.as_object().cloned().unwrap_or_default();
    fields.remove("created_at");
    Value::Object(fields)
}
