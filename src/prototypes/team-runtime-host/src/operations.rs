use crate::sqlite::Database;
use serde_json::{Value, json};
use std::{fs::{self, File, OpenOptions}, io, os::unix::fs::{MetadataExt, OpenOptionsExt}, path::{Path, PathBuf}};

pub const TEAM: &str = "default";

pub struct PiScope {
    pub config: PathBuf,
    pub session: String,
    pub identity: Value,
}

fn identity(path: &Path) -> Result<String, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.nlink() != 1
        || path.canonicalize().map_err(|error| error.to_string())?.as_os_str() != path.as_os_str()
    {
        return Err("approved Pi requires a canonical, singly linked path".into());
    }
    Ok(format!("{}:{}", metadata.dev(), metadata.ino()))
}

impl PiScope {
    pub fn new(file: &Path, config: &Path, expected: &str, session: &str, root: &Path, root_expected: &str) -> Result<Self, String> {
        let matches = if session == "default" { root == file } else {
            session.len() == 36 && session.bytes().enumerate().all(|(index, byte)| {
                if [8, 13, 18, 23].contains(&index) { byte == b'-' }
                else { byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) }
            }) && {
                let mut directory = root.as_os_str().to_owned();
                directory.push(".conversations");
                PathBuf::from(directory).join(format!("{session}.sqlite")) == file
            }
        };
        if !matches || identity(file)? != expected || identity(root)? != root_expected {
            return Err("approved Pi session path or identity mismatch".into());
        }
        if !fs::symlink_metadata(config).map_err(|error| error.to_string())?.is_file() ||
            config.canonicalize().map_err(|error| error.to_string())?.as_os_str() != config.as_os_str() {
            return Err("approved Pi requires a canonical config file".into());
        }
        Ok(Self { config: config.into(), session: session.to_owned(),
            identity: json!({"session":session,"identity":expected,"root":root,"rootIdentity":root_expected}) })
    }
}

pub fn lease(path: &Path) -> Result<File, String> {
    let describe = |error: io::Error| error.to_string();
    let file = match OpenOptions::new().write(true).create_new(true).mode(0o600).open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if !fs::symlink_metadata(path).map_err(describe)?.is_file() {
                return Err("approved host lock path is not a regular file".into());
            }
            OpenOptions::new().write(true).open(path).map_err(describe)?
        }
        Err(error) => return Err(describe(error)),
    };
    let actual = file.metadata().map_err(describe)?;
    let entry = fs::symlink_metadata(path).map_err(describe)?;
    if !entry.is_file() || entry.nlink() != 1 || (entry.dev(), entry.ino()) != (actual.dev(), actual.ino()) {
        return Err("approved host lock identity mismatch".into());
    }
    file.try_lock().map_err(|error| format!("approved database already has a host: {error}"))?;
    Ok(file)
}

pub fn verify(path: &Path, identity: &str, db: &Database) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.nlink() != 1
        || path.canonicalize().map_err(|error| error.to_string())?.as_os_str() != path.as_os_str()
        || format!("{}:{}", metadata.dev(), metadata.ino()) != identity
    {
        return Err("approved writer physical identity mismatch".into());
    }
    db.immediate(|| {
        if db.integer(c"SELECT 1 FROM records WHERE key='fixture:r5-sealed'", &[])?.is_some()
            || db.integer(c"SELECT 1 FROM team_dispatch WHERE status NOT IN ('finished','discarded') LIMIT 1",
                &[])?.is_some()
            || db.integer(c"SELECT 1 FROM records WHERE substr(key,1,8)='session:' AND
                (coalesce(json_extract(value,'$.status'),'') NOT IN ('idle','ended','error','paused','cancelled','interrupted')
                OR coalesce(json_type(value,'$.pendingTools'),'')!='array' OR json_array_length(value,'$.pendingTools')>0) LIMIT 1",
                &[])?.is_some()
            || db.integer(c"SELECT 1 WHERE EXISTS(SELECT 1 FROM ledger_agent_wait)
                OR EXISTS(SELECT 1 FROM ledger_agent_state WHERE state NOT IN ('idle','error'))
                OR EXISTS(SELECT 1 FROM records WHERE substr(key,1,5)='task:' AND coalesce(json_extract(value,'$.deleted'),0)=0
                    AND coalesce(json_extract(value,'$.status'),'') NOT IN ('todo','review','done','paused','blocked','cancelled'))",
                &[])?.is_some()
        {
            return Err("approved writer requires an unsealed database with no nonterminal work".into());
        }
        Ok(())
    })
}
