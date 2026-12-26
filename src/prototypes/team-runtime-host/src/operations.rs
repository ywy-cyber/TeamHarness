use crate::sqlite::Database;
use serde_json::{Value, json};
use std::{fs::{File, OpenOptions}, io, path::{Path, PathBuf}};

pub const TEAM: &str = "default";

pub struct PiScope {
    pub config: PathBuf,
    pub session: String,
    pub identity: Value,
}

fn identity(path: &Path) -> Result<String, String> {
    let info = crate::platform::file_info(path).map_err(|error| error.to_string())?;
    let canonical = path.canonicalize().map_err(|error| error.to_string())?;
    if info.reparse || !info.is_file || info.links != 1
        || !crate::platform::canonical_matches(path, &canonical)
    {
        return Err("approved Pi requires a canonical, singly linked path".into());
    }
    Ok(format!("{}:{}", info.identity.0, info.identity.1))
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
        let config_info = crate::platform::file_info(config).map_err(|error| error.to_string())?;
        let config_canonical = config.canonicalize().map_err(|error| error.to_string())?;
        if config_info.reparse || !config_info.is_file || config_info.links != 1
            || !crate::platform::canonical_matches(config, &config_canonical)
        {
            return Err("approved Pi requires a canonical config file".into());
        }
        Ok(Self { config: config.into(), session: session.to_owned(),
            identity: json!({"session":session,"identity":expected,"root":root,"rootIdentity":root_expected}) })
    }
}

pub fn lease(path: &Path) -> Result<File, String> {
    let describe = |error: io::Error| error.to_string();
    let file = match crate::platform::create_private(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if !crate::platform::file_info(path).map_err(describe)?.is_file {
                return Err("approved host lock path is not a regular file".into());
            }
            OpenOptions::new().write(true).open(path).map_err(describe)?
        }
        Err(error) => return Err(describe(error)),
    };
    let actual = file.metadata().map_err(describe)?;
    let entry = crate::platform::file_info(path).map_err(describe)?;
    if !actual.is_file() || !entry.is_file || entry.reparse || entry.links != 1
        || entry.identity != crate::platform::file_identity(&file).map_err(describe)?
    {
        return Err("approved host lock identity mismatch".into());
    }
    file.try_lock().map_err(|error| format!("approved database already has a host: {error}"))?;
    Ok(file)
}

pub fn verify(path: &Path, identity: &str, db: &Database) -> Result<(), String> {
    let info = crate::platform::file_info(path).map_err(|error| error.to_string())?;
    let canonical = path.canonicalize().map_err(|error| error.to_string())?;
    if info.reparse || !info.is_file || info.links != 1
        || !crate::platform::canonical_matches(path, &canonical)
        || format!("{}:{}", info.identity.0, info.identity.1) != identity
    {
        return Err("approved writer physical identity mismatch".into());
    }
    db.immediate(|| {
        if db.integer(c"SELECT 1 FROM records WHERE key='fixture:r5-sealed'", &[])?.is_some()
            || db.integer(c"SELECT 1 FROM team_dispatch d WHERE status NOT IN ('finished','discarded')
                AND NOT (status='needs_check' AND coalesce(json_extract(context,'$.needsCheckReason'),'') IN ('http_400','http_402','compaction'))
                AND NOT (status='pending' AND EXISTS (SELECT 1 FROM team_dispatch prior
                    WHERE prior.agent=d.agent AND prior.generation=d.generation AND prior.id<d.id
                    AND prior.status='needs_check' AND json_extract(prior.context,'$.needsCheckReason') IN ('http_400','http_402','compaction'))) LIMIT 1",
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
