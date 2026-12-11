use crate::{read_json, sqlite::Database, storage};
use serde_json::{Value, json};
use std::{fs::{self, File, OpenOptions}, io, os::unix::fs::{MetadataExt, OpenOptionsExt}, path::{Path, PathBuf}, process::{Command, Stdio}};
use teamharness_permission_policy as policy;

type Failure = (&'static str, String);

pub struct Approval {
    pub root: PathBuf,
    pub config: PathBuf,
    pub web: PathBuf,
    pub port: u16,
    pub pi: Option<PiApproval>,
}

pub struct PiApproval {
    pub node: PathBuf,
    pub presets: Value,
    pub workspace: PathBuf,
    pub workspace_identity: String,
}

fn canonical(path: &Path, directory: bool) -> Result<PathBuf, Failure> {
    let metadata = fs::symlink_metadata(path).map_err(storage)?;
    let resolved = path.canonicalize().map_err(storage)?;
    if resolved.as_os_str() != path.as_os_str()
        || if directory { !metadata.is_dir() } else { !metadata.is_file() }
    {
        return Err(storage("operation paths must be absolute canonical files or directories"));
    }
    Ok(resolved)
}

impl Approval {
    pub fn new(root: &Path, config: &Path, web: &Path, port: &str) -> Result<Self, Failure> {
        Self::with_pi(root, config, web, port, None)
    }

    pub fn with_pi(root: &Path, config: &Path, web: &Path, port: &str, node: Option<&Path>) -> Result<Self, Failure> {
        let root = canonical(root, false)?;
        let config = canonical(config, false)?;
        let web = canonical(web, true)?;
        canonical(&web.join("index.html"), false)?;
        let port = port.parse::<u16>().ok().filter(|port| *port != 0)
            .ok_or_else(|| storage("an explicit nonzero loopback port is required"))?;
        let pi = if let Some(node) = node {
            let node = canonical(node, false)?;
            let (presets, workspace, workspace_identity) = check_config(&node, &config)?;
            Some(PiApproval { node, presets, workspace, workspace_identity })
        } else {
            let settings: Value = serde_json::from_slice(&fs::read(&config).map_err(storage)?).map_err(storage)?;
            crate::presets(settings)?;
            None
        };
        Ok(Self { root, config, web, port, pi })
    }
}

fn check_config(node: &Path, config: &Path) -> Result<(Value, PathBuf, String), Failure> {
    let module = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../infrastructure/config.mjs");
    let child = Command::new(node).args(["--input-type=module", "--eval", r#"
        import {pathToFileURL} from 'node:url';
        const {loadProfiles, runStatus} = await import(pathToFileURL(process.argv[1]));
        const {profiles, active, presets} = loadProfiles(process.argv[2]);
        if (runStatus(profiles[active], false) !== 'ready') process.exit(2);
        const workspaces = new Set(Object.values(profiles).map(settings => settings.workspace));
        if (workspaces.size !== 1) process.exit(4);
        const entries = Object.keys(presets).length ? presets : Object.fromEntries(['A','B','C'].map(id => [id, active]));
        process.stdout.write(JSON.stringify({presets: Object.entries(entries).map(([id, profile]) => {
          const settings = profiles[profile];
          return {id, profile, model: settings.model, tools: settings.tools, network: settings.network,
            run_status: runStatus(settings, false)};
        }), workspace: [...workspaces][0]}));
    "#, "--"]).arg(module).arg(config).stdin(Stdio::null()).stderr(Stdio::null()).output().map_err(storage)?;
    if child.status.code() == Some(4) { return Err(storage("approved config profiles must share one workspace root")); }
    if !child.status.success() { return Err(storage("operator-approved Pi config must be valid and its active profile ready")); }
    let public: Value = serde_json::from_slice(&child.stdout).map_err(|_| storage("invalid Pi configuration projection"))?;
    let presets = public["presets"].clone();
    if !presets.is_array() { return Err(storage("invalid Pi configuration projection")); }
    let workspace = public["workspace"].as_str().map(PathBuf::from)
        .ok_or_else(|| storage("invalid Pi configuration workspace"))?;
    let identity = pin_workspace(&workspace)?;
    Ok((presets, workspace, identity))
}

fn pin_workspace(path: &Path) -> Result<String, Failure> {
    let entry = fs::symlink_metadata(path).map_err(storage)?;
    if entry.file_type().is_symlink() || !entry.is_dir()
        || path.canonicalize().map_err(storage)?.as_os_str() != path.as_os_str()
    {
        return Err(storage("approved workspace root must be an absolute canonical directory"));
    }
    let directory = File::open(path).map_err(storage)?;
    let actual = directory.metadata().map_err(storage)?;
    if !actual.is_dir() { return Err(storage("approved workspace root is not a directory")); }
    Ok(format!("{}:{}", actual.dev(), actual.ino()))
}

pub fn project_member_tools(node: &Path, config: &Path, scope: Value, workspace_read: bool) -> Result<Value, Failure> {
    let prototypes = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let module = prototypes.join("team-runtime-host/member-tool-projection.mjs");
    let config_module = prototypes.join("../infrastructure/config.mjs");
    let document: Value = serde_json::from_slice(&fs::read(config).map_err(storage)?).map_err(storage)?;
    let mode = scope["permissionMode"].as_str().and_then(policy::Mode::parse)
        .ok_or_else(|| storage("invalid permission mode"))?;
    let profile_tools = if scope["saved"] == true {
        policy::profile_tools_from_config(&document, scope["actor"].as_str(), None)
    } else {
        policy::profile_tools_from_config(&document, None, scope["activeProfile"].as_str())
    }.ok_or_else(|| ("not_found", "Agent 预设不存在".into()))?;
    let granted = policy::granted_tools(mode, &profile_tools, None);
    let actor = scope["actor"].clone();
    let child = Command::new(node).args(["--input-type=module", "--eval", r#"
        import {pathToFileURL} from 'node:url';
        const {loadProfiles} = await import(pathToFileURL(process.argv[1]));
        const {memberToolProjection} = await import(pathToFileURL(process.argv[2]));
        const {profiles, active, presets} = loadProfiles(process.argv[3]);
        const scope = JSON.parse(process.argv[4]);
        const {actor, saved, activeProfile, roleProfile, memberSettings, policyTools} = scope;
        const savedPresets = Object.keys(presets).length ? presets : {A: active, B: active, C: active};
        const profile = saved ? Object.hasOwn(savedPresets, actor) && savedPresets[actor]
          : Object.hasOwn(profiles, activeProfile) ? activeProfile : active;
        const settings = Object.hasOwn(profiles, profile) ? profiles[profile] : undefined;
        if (!settings) process.exit(3);
        const role = roleProfile === null ? settings : Object.hasOwn(profiles, roleProfile) && profiles[roleProfile];
        let projection = memberToolProjection({actor, settings, memberSettings: memberSettings ?? undefined,
          policyTools, workspaceRead: scope.workspaceRead === true});
        const value = settings.network && role?.network
          ? {...projection, availability: 'configured', writable: false}
          : null;
        process.stdout.write(JSON.stringify(value));
    "#, "--"]).arg(config_module).arg(module).arg(config).arg({
        let mut scope = scope;
        if let Some(object) = scope.as_object_mut() {
            object.insert("workspaceRead".into(), json!(workspace_read));
            object.insert("policyTools".into(), json!(granted));
        }
        scope.to_string()
    })
        .stdin(Stdio::null()).stderr(Stdio::null()).output().map_err(storage)?;
    if child.status.code() == Some(3) { return Err(("not_found", "Agent 预设不存在".into())); }
    if !child.status.success() { return Err(storage("invalid member tool projection")); }
    let mut value: Value = serde_json::from_slice(&child.stdout).map_err(|_| storage("invalid member tool projection"))?;
    if value.is_null() { return Ok(offline_member_tools()); }
    // 当前档位授予上限与本轮生效工具必须由服务端显式给出，读侧不再只给 `available_tools`。
    if !value.is_object() { return Err(storage("invalid member tool projection")); }
    let active = value["tools"].clone();
    if let Some(object) = value.as_object_mut() {
        object.insert("agent".into(), actor);
        object.insert("granted_tools".into(), json!(granted));
        object.insert("active_tools".into(), active);
        object.entry("availability").or_insert(json!("configured"));
    }
    Ok(value)
}

pub fn offline_member_tools() -> Value {
    json!({"tools":[], "available_tools":[], "core_tools":[], "defaults":{"tools":[]},
        "unsupported_tools":[], "restricted_tools":[], "granted_tools":[], "active_tools":[],
        "availability":"offline", "writable":false})
}

pub fn check_queue(db: &Database) -> Result<(), Failure> {
    let seals = read_json(db, "SELECT value FROM records WHERE key='fixture:r5-sealed'")?;
    if !seals.is_empty() { return Err(storage("sealed database cannot be used as a writer")); }
    let outstanding = read_json(db, "SELECT json_object('status',status,'count',count(*)) FROM team_dispatch
        WHERE status NOT IN ('finished','discarded') GROUP BY status ORDER BY status")?;
    if !outstanding.is_empty() {
        return Err(storage(format!("operator must reconcile nonterminal dispatches before startup: {outstanding:?}")));
    }
    let sessions = read_json(db, "SELECT json(count(*)) FROM records WHERE substr(key,1,8)='session:'
        AND (coalesce(json_extract(value,'$.status'),'') NOT IN ('idle','ended','error','paused','cancelled','interrupted')
        OR coalesce(json_type(value,'$.pendingTools'),'')!='array' OR json_array_length(value,'$.pendingTools')>0)")?;
    if sessions.as_slice() != [serde_json::json!(0)] {
        return Err(storage("operator must reconcile active execution records before startup"));
    }
    let work = read_json(db, "SELECT json(EXISTS(SELECT 1 FROM ledger_agent_wait)
        OR EXISTS(SELECT 1 FROM ledger_agent_state WHERE state NOT IN ('idle','error'))
        OR EXISTS(SELECT 1 FROM records WHERE substr(key,1,5)='task:' AND coalesce(json_extract(value,'$.deleted'),0)=0
            AND coalesce(json_extract(value,'$.status'),'') NOT IN ('todo','review','done','paused','blocked','cancelled')))")?;
    if work.as_slice() != [serde_json::json!(0)] {
        return Err(storage("operator must reconcile outstanding wait, agent or task records before startup"));
    }
    Ok(())
}

pub fn lease(path: &Path) -> Result<File, Failure> {
    let file = match OpenOptions::new().write(true).create_new(true).mode(0o600).open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            canonical(path, false)?;
            OpenOptions::new().write(true).open(path).map_err(storage)?
        }
        Err(error) => return Err(storage(error)),
    };
    let actual = file.metadata().map_err(storage)?;
    let entry = fs::symlink_metadata(path).map_err(storage)?;
    if !entry.is_file() || entry.nlink() != 1 || (entry.dev(), entry.ino()) != (actual.dev(), actual.ino()) {
        return Err(storage("operations writer lock path or identity mismatch"));
    }
    file.try_lock().map_err(|error| storage(format!("physical database lock: {error}")))?;
    Ok(file)
}
