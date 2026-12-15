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

/// Harness 管理里保存的 Pi 模块根（配置顶层 `pi_root`）。
/// 存在时覆盖 worker 的 `PI_MODULES_ROOT`，用户改完不必重启服务。
pub fn pi_root(config: &Path) -> Option<String> {
    let bytes = fs::read(config).ok()?;
    let document: Value = serde_json::from_slice(&bytes).ok()?;
    document.get("pi_root").and_then(Value::as_str).map(str::trim)
        .filter(|value| !value.is_empty()).map(str::to_owned)
}

pub fn apply(command: &mut Command, config: Option<&Path>) {
    if let Some(config) = config {
        for (name, value) in pairs(config) {
            command.env(name, value);
        }
        if let Some(root) = pi_root(config) {
            command.env("PI_MODULES_ROOT", root);
        }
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

    /// Harness 管理保存的 `pi_root` 要真的进 worker 环境（运行时改完不必重启服务）。
    #[test]
    fn injects_configured_pi_root_into_worker_environment() {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!("teamharness-pi-root-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let config = directory.join("teamharness.json");
        fs::write(&config, r#"{"pi_root":"/opt/pi/@earendil-works"}"#).unwrap();
        assert_eq!(pi_root(&config).as_deref(), Some("/opt/pi/@earendil-works"));
        let mut command = Command::new("true");
        apply(&mut command, Some(&config));
        let injected: Vec<_> = command.get_envs()
            .filter(|(name, _)| *name == "PI_MODULES_ROOT")
            .map(|(_, value)| value.map(|value| value.to_string_lossy().into_owned()))
            .collect();
        assert_eq!(injected, vec![Some("/opt/pi/@earendil-works".to_owned())]);
        let missing = directory.join("absent.json");
        assert_eq!(pi_root(&missing), None);
        let _ = fs::remove_dir_all(directory);
    }
}
