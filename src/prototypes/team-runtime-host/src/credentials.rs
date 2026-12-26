use serde_json::Value;
use std::{fs, path::Path, process::Command};

/// Credentials saved by `PATCH /api/v2/harness` live beside the deploy config.
/// Each new Pi worker/helper receives the current values; long-lived Rust host
/// processes do not need a restart to pick up newly saved profile keys.
pub fn pairs(config: &Path) -> Vec<(String, String)> {
    let Some(directory) = config.parent() else { return Vec::new(); };
    let Ok(bytes) = fs::read(directory.join("teamharness.credentials.json")) else { return Vec::new(); };
    let Ok(Value::Object(values)) = serde_json::from_slice::<Value>(&bytes) else { return Vec::new(); };
    values.into_iter().filter_map(|(name, value)| {
        let valid = !name.is_empty() && name.len() <= 128 && name.bytes().enumerate().all(|(index, byte)| {
            byte == b'_' || byte.is_ascii_uppercase() || (index > 0 && byte.is_ascii_digit())
        });
        valid.then(|| value.as_str().map(|text| (name, text.to_owned()))).flatten()
    }).collect()
}

pub fn apply(command: &mut Command, config: Option<&Path>) {
    if let Some(config) = config {
        for (name, value) in pairs(config) {
            command.env(name, value);
        }
    }
    if std::env::var_os("TEAMHARNESS_FROZEN_RUNTIME").is_some() {
        command.env_remove("NODE_OPTIONS").env_remove("NODE_PATH");
    }
    command.env_remove("TEAMHARNESS_RESUME");
    if std::env::var_os("TEAMHARNESS_MEMORY_LIMIT").is_some() {
        command.env("NODE_OPTIONS", "--max-old-space-size=512 --max-semi-space-size=16");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn reads_valid_credential_pairs_only() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!("teamharness-credentials-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let config = directory.join("teamharness.json");
        fs::write(&config, "{}").unwrap();
        fs::write(directory.join("teamharness.credentials.json"),
            r#"{"HARNESS_A_KEY":"value","bad-name":"skip","HARNESS_B_KEY":1}"#).unwrap();
        assert_eq!(pairs(&config), vec![("HARNESS_A_KEY".to_owned(), "value".to_owned())]);
        let _ = fs::remove_dir_all(directory);
    }

}
