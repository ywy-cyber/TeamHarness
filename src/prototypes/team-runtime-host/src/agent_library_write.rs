use crate::sqlite::{Database, Value::Text};
use regex::Regex;
use serde_json::Value;
use std::{fs, path::Path, sync::LazyLock};
use teamharness_agent_library as schema;

const JS_SPACE: &str = r"\x09-\x0d\x20\u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
static BEARER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("(?i-u:Bearer)[{JS_SPACE}]+[^{JS_SPACE}]+")).unwrap());
static SECRET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"sk-[A-Za-z0-9_-]+").unwrap());

fn redact(text: &str) -> String {
    SECRET
        .replace_all(&BEARER.replace_all(text, "Bearer [REDACTED]"), "[REDACTED]")
        .into_owned()
}

fn config_path(fixture: &Path, approved: Option<&Path>) -> Result<std::path::PathBuf, String> {
    if let Some(path) = approved {
        return Ok(path.to_owned());
    }
    let directory = fixture.parent()
        .filter(|path| path.extension().and_then(|value| value.to_str()) == Some("r5-runtime"))
        .ok_or("Agent library requires the isolated runtime root writer")?;
    if !fixture.file_name().and_then(|name| name.to_str())
        .is_some_and(|name| name.ends_with(".manual-dispatch-fixture.sqlite"))
    {
        return Err("Agent library requires the isolated runtime root writer".into());
    }
    Ok(directory.join("fixture-config.json"))
}

fn profile_exists(profiles: &serde_json::Map<String, Value>, profile: &str) -> bool {
    profiles.contains_key(profile)
}

pub(crate) fn append(db: &Database, fixture: &Path, draft: &Value, approved: Option<&Path>) -> Result<Value, String> {
    let parsed = schema::parse_draft(draft).map_err(|error| error.render())?;
    let path = config_path(fixture, approved)?;
    let config: Value = serde_json::from_slice(&fs::read(path)
        .map_err(|_| "Agent library config unavailable")?)
        .map_err(|_| "Agent library config invalid")?;
    if let Some(value) = draft.get("skills") {
        let names = schema::skills::parse(value).map_err(|error| error.render())?;
        if schema::skills::descriptions(&config, &names).len() != names.len() {
            return Err("agent_library:技能不存在或 SKILL.md 无效".into());
        }
    }
    let profiles = config["profiles"].as_object().ok_or("Agent library config has no profiles")?;
    let active = config["active"].as_str().ok_or("Agent library config has no active profile")?;
    // 新格式自带 model，但仍保留 profile 作为工具策略的基座 lineage；缺省落到 active。
    let profile = match &parsed {
        schema::Draft::Legacy(draft) => draft.profile.clone(),
        schema::Draft::Canonical(draft) => draft.profile.clone().unwrap_or_else(|| active.to_owned()),
    };
    if !profile_exists(profiles, &profile) {
        return Err("agent_library:模型 profile 不存在".into());
    }
    let created_at = crate::now();
    let id = parsed.id().to_owned();
    db.immediate(|| {
        if approved.is_none() && db.integer(c"SELECT 1 FROM records WHERE key='fixture:r5-runtime-writer' AND value='true'
            AND NOT EXISTS (SELECT 1 FROM records WHERE key IN ('fixture:r5-sealed','fixture:r5-runtime-conversation'))",
            &[])? != Some(1)
        {
            return Err("Agent library requires the isolated runtime root writer".into());
        }
        let counter_key = format!("agent-library-counter:{id}");
        let prior = db.text(c"SELECT COALESCE((SELECT value FROM records WHERE key=?),'0')", &[Text(&counter_key)])?;
        let prior: Value = serde_json::from_str(&prior).map_err(|_| "invalid Agent version counter")?;
        let counter = if prior.is_null() { Some(0) } else { prior.as_i64() }
            .filter(|value| (0..=schema::MAX_SAFE_INTEGER).contains(value))
            .ok_or("invalid Agent version counter")?;
        let requested = parsed.version();
        let existing = match requested {
            Some(version) => {
                let key = format!("agent-library:{id}:{version}");
                let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'null')", &[Text(&key)])?;
                let record: Value = serde_json::from_str(&raw).map_err(|_| "invalid Agent version record")?;
                (!record.is_null()).then_some(record)
            }
            None => None,
        };
        let intended_version = requested.unwrap_or_else(|| counter.saturating_add(1));
        let intended = match &parsed {
            schema::Draft::Legacy(draft) => schema::legacy_record(draft, intended_version),
            schema::Draft::Canonical(draft) =>
                schema::canonical_record(draft, intended_version, &profile, created_at),
        };
        match schema::resolve_version(counter, requested, existing.as_ref(), &intended)
            .map_err(|error| error.render())?
        {
            schema::Resolution::Replay(record) => Ok(record),
            schema::Resolution::Create(version) => {
                let record = match &parsed {
                    schema::Draft::Legacy(draft) => schema::legacy_record(draft, version),
                    schema::Draft::Canonical(draft) =>
                        schema::canonical_record(draft, version, &profile, created_at),
                };
                // 整个 JSON 一起脱敏：prompt 与模型字段里的 tok 形态都不会落盘明文。
                let body = redact(&record.to_string());
                let record: Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;
                let key = format!("agent-library:{id}:{version}");
                db.run(c"INSERT INTO records(key,value) VALUES (?,?)", &[Text(&key), Text(&body)])?;
                if db.integer(c"SELECT changes()", &[])? != Some(1) {
                    return Err("Agent version insert wrote zero rows".into());
                }
                db.run(c"INSERT INTO records(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    &[Text(&counter_key), Text(&version.to_string())])?;
                if db.integer(c"SELECT changes()", &[])? != Some(1) {
                    return Err("Agent version counter wrote zero rows".into());
                }
                Ok(record)
            }
        }
    })
}
