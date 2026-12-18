//! A trusted installation consists of one directory (or directory link) per skill.
//! A model supplies a name, never a path. Only the regular SKILL.md may be returned.
use crate::{invalid, SchemaError};
use serde_json::{json, Value};
use std::{collections::BTreeSet, fs, io::Read, path::{Path, PathBuf}};

fn valid(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.as_bytes()[0].is_ascii_alphanumeric()
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub fn parse(names: &Value) -> Result<Vec<String>, SchemaError> {
    let bad = || invalid("skills 须为不重复的技能名数组（最多 128 项）");
    let mut seen = BTreeSet::new();
    names.as_array().filter(|v| v.len() <= 128).ok_or_else(bad)?.iter().map(|v| {
        v.as_str().filter(|s| valid(s) && seen.insert(*s)).map(String::from).ok_or_else(bad)
    }).collect()
}

pub fn root(config: &Value) -> Option<PathBuf> {
    if let Some(path) = config.get("skills_root") {
        return path.as_str().map(PathBuf::from).filter(|p| p.is_absolute());
    }
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(|home| PathBuf::from(home).join(".agents/skills")).filter(|p| p.is_absolute())
}

fn metadata(text: &str, name: &str) -> Option<String> {
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    if lines.next()?.trim_end() != "---" { return None; }
    let mut id = None;
    let mut description = None;
    let mut multiline = false;
    for line in lines {
        if line.trim_end() == "---" {
            let desc: String = description?;
            return (id == Some(name) && (1..=500).contains(&desc.chars().count())
                && !desc.chars().any(char::is_control)).then_some(desc);
        }
        if multiline && line.starts_with(' ') {
            let desc: &mut String = description.as_mut()?;
            if !desc.is_empty() { desc.push(' '); }
            desc.push_str(line.trim());
            continue;
        }
        multiline = false;
        let Some((key, raw)) = line.split_once(':') else { continue };
        let raw = raw.trim();
        let value = ['\'', '"'].iter().find_map(|&q| raw.strip_prefix(q)?.strip_suffix(q)).unwrap_or(raw).trim();
        match key {
            "name" if id.is_none() => id = Some(value),
            "description" if description.is_none() => {
                multiline = matches!(raw, ">" | "|" | ">-" | "|-");
                description = Some(if multiline { String::new() } else { value.to_owned() });
            }
            "name" | "description" => return None,
            _ => (),
        }
    }
    None
}

fn read(root: &Path, name: &str, body: bool) -> Option<(String, String)> {
    if !valid(name) { return None; }
    let dir = root.join(name).canonicalize().ok()?;
    let path = dir.join("SKILL.md");
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 65536 { return None; }
    use std::io::{BufRead, BufReader};
    let file = fs::File::open(&path).ok()?;
    if !file.metadata().ok()?.is_file() || path.symlink_metadata().ok()?.is_symlink() { return None; }
    let mut reader = BufReader::new(file.take(65537));
    let mut text = String::new();
    // Apply the same header limit on discovery and on invocation.
    loop {
        let start = text.len();
        if reader.read_line(&mut text).ok()? == 0 || text.len() > 8192 { return None; }
        if start > 0 && text[start..].trim_end() == "---" { break; }
    }
    let description = metadata(&text, name)?;
    if body {
        reader.read_to_string(&mut text).ok()?;
        if text.len() > 65536 { return None; }
    }
    Some((description, text))
}

pub fn catalog(config: &Value) -> Value {
    let path = root(config);
    let entries = path.as_ref().and_then(|p| fs::read_dir(p).ok());
    let ready = entries.is_some();
    let mut items = Vec::new();
    let mut invalid = Vec::new();
    for entry in entries.into_iter().flatten().flatten() {
        let Ok(name) = entry.file_name().into_string() else { continue };
        if name.starts_with('.') || !entry.path().is_dir() { continue; }
        match read(path.as_ref().unwrap(), &name, false) {
            Some((description, _)) => items.push(json!({"name":name,"description":description})),
            None => invalid.push(name),
        }
    }
    items.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    invalid.sort();
    json!({"root":path,"configured":config.get("skills_root").is_some(),"ready":ready,"items":items,"invalid":invalid})
}

pub fn effective(version: &Value, settings: &Value) -> Vec<String> {
    let mut names = parse(&version["skills"]).unwrap_or_default();
    if let Some(value) = settings.get("skills").filter(|value| !value.is_null()) {
        let selected = parse(value).unwrap_or_default();
        names.retain(|name| selected.contains(name));
    }
    names
}

pub fn load(config: &Value, version: &Value, settings: &Value, name: &str) -> Option<String> {
    if !effective(version, settings).iter().any(|s| s == name) { return None; }
    read(&root(config)?, name, true).map(|(_, text)| text)
}

pub fn descriptions(config: &Value, names: &[String]) -> Vec<Value> {
    let Some(root) = root(config) else { return vec![] };
    names.iter().filter_map(|name| {
        let (description, _) = read(&root, name, false)?;
        Some(json!({"name":name,"description":description}))
    }).collect()
}
