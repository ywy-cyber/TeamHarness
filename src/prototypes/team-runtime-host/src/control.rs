use crate::{GENERATION, Host, audit, chat, emit, event_review, new_task, now, permission, session_config,
    sqlite::Value::{Integer, Text}, workspace_prompt};
use serde_json::{Value, json};
use teamharness_permission_policy as policy;
#[path = "agent_library_write.rs"]
mod agent_library_write;
#[path = "role_write.rs"]
mod role_write;
#[path = "member_tools_write.rs"]
mod member_tools_write;

pub fn handle(host: &mut Host<'_>, frame: &str) -> Result<(), String> {
    let parsed: Value = match serde_json::from_str(frame) {
        Ok(parsed) => parsed,
        Err(_) => {
            emit(json!({"event":"control_result","request_id":null,"ok":false,"error":"invalid control JSON"}));
            return Ok(());
        }
    };
    let request_id = parsed["request_id"].as_str().filter(|id| !id.is_empty() && id.len() <= 128);
    let mut refresh = false;
    let result = if request_id.is_none() {
        Err("invalid request_id".into())
    } else if host.approved_config.is_some() && !match parsed["op"].as_str() {
        Some("restrict_permission" | "permission_state" | "append_agent_version" | "bind_agent_role" | "patch_member_tools"
            | "patch_reception" | "preview_context" | "compact_agent" | "context_usage"
            | "publish_conversation" | "rename_conversation" | "archive_conversation" | "conversation_config" | "set_conversation_config"
            | "patch_conversation_config" | "migrate_conversation_config" | "stop"
            | "audit_log" | "workspace_prompt_versions" | "workspace_prompt_version"
            | "rollback_workspace_prompt") => true,
        Some("goal" | "chat" | "manual_run" | "new_task" | "satisfy_task" | "event" | "add_agent" | "remove_agent"
            | "list_agent" | "help") => host.operations_pi.is_some(),
        _ => false,
    }
    {
        Err("network: operations mode does not admit Agent runs".into())
    } else {
        match parsed["op"].as_str() {
            Some("manual_run") => host.kickoff(&parsed["body"]),
            Some("goal") => {
                let receipt = crate::goals::admit(host, parsed["text"].as_str().unwrap_or_default());
                refresh = receipt.as_ref().is_ok_and(|r| r["changed"] == true);
                receipt
            }
            Some("chat") => match parsed["text"].as_str() {
                Some(text) => match crate::members::reconcile(host) {
                    Ok(_) => {
                        let receipt = chat::admit(&host.db, host.team(), host.generation, now(), text);
                        refresh = receipt.is_ok();
                        receipt
                    }
                    Err(error) => Err(format!("config: 成员对账失败: {error}")),
                },
                None => Err("expected chat text".into()),
            },
            Some("new_task" | "satisfy_task" | "event") => {
                let receipt = new_task::admit(host, &parsed);
                refresh = receipt.as_ref().is_ok_and(|value| value["replayed"] != true);
                receipt
            }
            Some("add_agent" | "remove_agent") => {
                let receipt = new_task::admit(host, &parsed);
                refresh = receipt.is_ok();
                receipt
            }
            Some("list_agent" | "help") => new_task::admit(host, &parsed),
            Some("permission_state") => permission::state(host),
            Some("restrict_permission") => {
                let patch = &parsed["patch"];
                if patch.as_object().is_some_and(|fields| fields.contains_key("concurrency")) {
                    match permission::set_concurrency(&host.db, host.generation, patch) {
                        Ok(concurrency) => {
                            host.refresh()?;
                            let mut payload = permission::conversation_state(host)?;
                            if let Some(object) = payload.as_object_mut() {
                                object.insert("event".into(), json!("permission_restricted"));
                                object.insert("generation".into(), json!(host.generation));
                                object.insert("changed".into(), json!(true));
                                object.insert("concurrency".into(), json!(concurrency));
                            }
                            Ok(payload)
                        }
                        Err(error) => {
                            audit_control_denied(host, "permission", &patch.to_string(), denial_code(&error));
                            Err(error)
                        }
                    }
                } else {
                let previous = permission::mode(&host.db)?;
                match permission::restrict(&host.db, host.team(), host.generation, now(), patch,
                    host.gate) {
                    Ok(changed) => {
                        if let Some(generation) = changed {
                            if host.approved_config.is_some() && host.operations_pi.is_none() { host.generation = generation; }
                            host.refresh()?;
                        }
                        let mut payload = permission::conversation_state(host)?;
                        if let Some(object) = payload.as_object_mut() {
                            object.insert("event".into(), json!("permission_restricted"));
                            object.insert("previous".into(), json!(previous.as_str()));
                            object.insert("generation".into(), json!(host.generation));
                            object.insert("changed".into(), json!(changed.is_some()));
                        }
                        Ok(payload)
                    }
                    // P7 加固：切档被拒（非法 patch / 闸门关闭 / 代次失配）也要留审计行，
                    // `tool=permission`、`reason=错误码`；审计失败不覆盖原始拒绝原因。
                    Err(error) => {
                        let target = parsed["patch"].to_string();
                        audit_control_denied(host, "permission", &target, denial_code(&error));
                        Err(error)
                    }
                }
                }
            }
            Some("append_agent_version") if host.approved_config.is_none() || host.approved_root =>
                agent_library_write::append(&host.db, host.fixture, &parsed["draft"], host.approved_config),
            Some("bind_agent_role") => match parsed["agent"].as_str() {
                Some(agent) => match role_write::bind(&host.db, host.team(), agent, &parsed["patch"], &parsed["reference"], now()) {
                    Ok((binding, changed)) => {
                        if changed { host.refresh()?; }
                        Ok(binding)
                    }
                    Err(error) => Err(error),
                },
                None => Err("invalid Agent".into()),
            },
            Some("patch_member_tools") => match (parsed["agent"].as_str(), parsed["generation"].as_i64()) {
                (Some(agent), Some(generation)) => {
                    let authorized = member_tools_write::AuthorizedPatch {
                        generation, scope: &parsed["scope"], projection: &parsed["projection"], request: &parsed["request"],
                    };
                    match member_tools_write::apply(&host.db, host.team(), agent, now(), authorized) {
                        Ok(changed) => {
                            if changed { host.refresh()?; }
                            Ok(json!({"event":"member_tools_patched","changed":changed}))
                        }
                        Err(error) => Err(error),
                    }
                }
                _ => Err("invalid member tool patch frame".into()),
            },
            Some("publish_conversation") => publish_conversation(host, &parsed["conversation"]),
            Some("rename_conversation") => {
                let id = parsed["id"].as_str().filter(|id| !id.is_empty()).ok_or("config: 缺少会话 id")?;
                let body = parsed["body"].as_object().filter(|fields| fields.len() == 1)
                    .ok_or("config: 仅接受 title")?;
                let title = body.get("title").and_then(Value::as_str).map(str::trim)
                    .filter(|title| !title.is_empty() && title.encode_utf16().count() <= 80)
                    .ok_or("config: 名称须为1–80字符")?;
                if id == "default" { return Err("permission: 默认会话名称固定".into()); }
                let key = format!("conversation:{id}");
                let raw = host.db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'')",
                    &[Text(&key)])?;
                if raw.is_empty() { return Err("not_found: 会话不存在".into()); }
                let mut record: Value = serde_json::from_str(&raw).map_err(|error| format!("config: {error}"))?;
                if record.get("archived_at").is_some_and(|value| !value.is_null()) {
                    return Err("not_found: 会话不存在".into());
                }
                record["title"] = json!(title);
                let db = &host.db;
                let value = record.to_string();
                db.immediate(|| {
                    db.run(c"UPDATE records SET value=? WHERE key=?", &[Text(&value), Text(&key)])?;
                    if db.integer(c"SELECT changes()", &[])? != Some(1) {
                        return Err("config: 会话改名写入失败".to_string());
                    }
                    Ok(())
                })?;
                Ok(record)
            }
            Some("archive_conversation") => {
                let id = parsed["id"].as_str().filter(|id| !id.is_empty()).ok_or("config: 缺少会话 id")?;
                if id == "default" { return Err("permission: 默认会话不能清理".into()); }
                let key = format!("conversation:{id}");
                let raw = host.db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'')",
                    &[Text(&key)])?;
                if raw.is_empty() { return Err("not_found: 会话不存在".into()); }
                let mut record: Value = serde_json::from_str(&raw).map_err(|error| format!("config: {error}"))?;
                if record.get("archived_at").is_some_and(|value| !value.is_null()) {
                    return Err("not_found: 会话不存在".into());
                }
                record["archived_at"] = json!(now());
                let db = &host.db;
                let value = record.to_string();
                db.immediate(|| {
                    db.run(c"UPDATE records SET value=? WHERE key=?", &[Text(&value), Text(&key)])?;
                    if db.integer(c"SELECT changes()", &[])? != Some(1) {
                        return Err("config: 会话归档写入失败".to_string());
                    }
                    Ok(())
                })?;
                Ok(json!({"id": id, "archived": true}))
            }
            Some("patch_reception") => crate::reception::patch(host, &parsed),
            Some("preview_context") => crate::context_ops::preview(host, &parsed),
            Some("compact_agent") => crate::context_ops::compact(host, &parsed),
            Some("context_usage") => crate::context_ops::usage(host, &parsed),
            Some("conversation_config") => session_config::view(host),
            Some("set_conversation_config") => session_config::set(host, &parsed["config"]),
            Some("patch_conversation_config") => session_config::patch(host, &parsed["patch"]),
            Some("migrate_conversation_config") => session_config::migrate(host),
            Some("fixture_event_review") => {
                let receipt = review(host, &parsed);
                refresh = receipt.as_ref().is_ok_and(|value| value.get("result").is_some());
                receipt
            }
            // P7：审计流与 workspace 提示词版本的读入口（HTTP 侧只是这些 op 的薄投影）。
            Some("audit_log") => audit::list(&host.db, host.session(),
                parsed["after"].as_i64().unwrap_or(0), parsed["limit"].as_u64().unwrap_or(100))
                .map_err(|error| format!("config: {error}")),
            Some("workspace_prompt_versions") => workspace_prompt::versions(host, &parsed).map_err(control_failure),
            Some("workspace_prompt_version") => workspace_prompt::version(host, &parsed).map_err(control_failure),
            Some("rollback_workspace_prompt") => workspace_prompt::rollback(host, &parsed).map_err(control_failure),
            Some("stop") => Ok(host.stop()?),
            Some("release") => match parsed["dispatch_id"].as_i64().filter(|id| *id > 0) {
                Some(id) => host.release(id).map(|()| json!({"event":"released","id":id})),
                None => Err("expected positive dispatch_id".into()),
            },
            _ => Err("unknown control operation".into()),
        }
    };
    match result {
        Ok(result) => emit(json!({"event":"control_result","request_id":request_id,"ok":true,"result":result})),
        Err(error) => emit(json!({"event":"control_result","request_id":request_id,"ok":false,"error":error})),
    }
    if refresh {
        host.refresh()?;
    }
    Ok(())
}

/// 控制面错误码：拒绝统一成 `permission: …`，结构问题统一成 `config: …`，其余原样。
fn control_failure((code, message): workspace_prompt::Failure) -> String {
    match code {
        "tool_permission" => format!("permission: {message}"),
        "arguments" => format!("config: {message}"),
        _ => format!("{code}: {message}"),
    }
}

/// 切档被拒的审计行：`tool=permission`、`reason=错误码`、`decision=denied`。
/// 审计写失败不回传——调用方必须仍看到原始拒绝原因，不能把"闸门关闭"变成"audit"。
fn audit_control_denied(host: &Host<'_>, tool: &str, target: &str, code: &str) {
    let mode = permission::effective(host).unwrap_or(policy::DEFAULT_MODE);
    let target: String = target.chars().take(4096).collect();
    let _ = audit::record(&host.db, &audit::Event {
        session: host.session(), agent: "user", mode, tool, target: &target, bytes: 0,
        decision: "denied", reason: code,
    });
}

/// 把控制面拒绝映射到稳定错误码，写审计用；与 `r5-sealed-api/src/runtime.rs::control` 的
/// `permission:` / `config:` 前缀口径一致。
fn denial_code(error: &str) -> &'static str {
    if error.contains(policy::OPERATOR_NOT_ENABLED) {
        policy::OPERATOR_NOT_ENABLED
    } else if error == "control_stop" {
        "control_stop"
    } else if error.starts_with("permission:") {
        "permission"
    } else if crate::busy_store_error(error) {
        "runtime_busy"
    } else {
        "tool_permission"
    }
}

fn publish_conversation(host: &Host<'_>, record: &Value) -> Result<Value, String> {
    let invalid = || "invalid fixture conversation publication".to_owned();
    if !host.approved_root && (!host.fixture.file_name().and_then(|name| name.to_str())
        .is_some_and(|name| name.ends_with(".manual-dispatch-fixture.sqlite"))
        || host.fixture.parent().and_then(|path| path.extension()).and_then(|value| value.to_str()) != Some("r5-runtime")) {
        return Err(invalid());
    }
    let id = record["id"].as_str().filter(|id| id.len() == 36 &&
        id.bytes().enumerate().all(|(position, byte)| if [8, 13, 18, 23].contains(&position) {
            byte == b'-'
        } else { byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) })).ok_or_else(invalid)?;
    let shape_ok = record.as_object().is_some_and(|fields| {
        (fields.len() == 4 || fields.len() == 5)
            && fields.keys().all(|key| matches!(key.as_str(),
                "id" | "title" | "agents" | "created_at" | "workspace"))
    });
    let workspace_ok = record.get("workspace")
        .is_none_or(|value| value.is_null() || value.as_str().is_some());
    if !shape_ok || !workspace_ok
        || record["title"].as_str().is_none_or(str::is_empty)
        || record["created_at"].as_i64().is_none_or(|at| at <= 0)
        || record["agents"].as_array().is_none_or(|agents| agents.is_empty() ||
            agents.iter().any(|agent| agent.as_str().is_none_or(str::is_empty))) {
        return Err(invalid());
    }
    host.db.immediate(|| {
        if host.approved_config.is_some() && !host.approved_root { return Err(invalid()); }
        if !host.approved_root && host.db.integer(c"SELECT 1 FROM records WHERE key='fixture:r5-runtime-writer' AND value='true'
            AND NOT EXISTS (SELECT 1 FROM records WHERE key IN ('fixture:r5-sealed','fixture:r5-runtime-conversation'))", &[])? != Some(1) {
            return Err(invalid());
        }
        host.db.run(c"INSERT INTO records(key,value) VALUES (?,?)",
            &[Text(&format!("conversation:{id}")), Text(&record.to_string())])?;
        if host.db.integer(c"SELECT changes()", &[])? != Some(1) {
            return Err("fixture conversation publication wrote zero rows".into());
        }
        Ok(json!({"event":"conversation_published","id":id}))
    })
}

fn review(host: &Host<'_>, frame: &Value) -> Result<Value, String> {
    let deny = || "invalid fixture review control frame".to_owned();
    let dispatch = frame["dispatch_id"].as_i64().filter(|id| host.children.contains_key(id)).ok_or_else(deny)?;
    if frame["generation"].as_i64() != Some(host.generation)
        || frame.as_object().ok_or_else(deny)?.keys().any(|key|
            !matches!(key.as_str(), "op" | "request_id" | "dispatch_id" | "generation" | "args")) {
        return Err(deny());
    }
    let args = &frame["args"];
    let action = args["action"].as_str().ok_or_else(deny)?;
    transact_review(host, dispatch, action, args, true).map_err(|error|
        if error == "arguments" { deny() } else { error })
}

pub(super) fn worker_review(host: &Host<'_>, dispatch: i64, name: &str, args: &Value) -> Result<Value, String> {
    let action = match name {
        "satisfy_item" => "request",
        "review_item" => "decide",
        _ => return Err("tool_permission".into()),
    };
    let receipt = transact_review(host, dispatch, action, args, false)?;
    if let Some(result) = receipt.get("result") {
        Ok(result.clone())
    } else {
        Err(receipt["error"]["code"].as_str().unwrap_or("tool_failed").to_owned())
    }
}

fn transact_review(host: &Host<'_>, dispatch: i64, action: &str, args: &Value, fixture: bool) -> Result<Value, String> {
    let deny = || "arguments".to_owned();
    let evidence = args["evidence"].as_str().filter(|value| value.len() <= 2048).ok_or_else(deny)?;
    if evidence.contains('\0') || args["action"] != action {
        return Err(deny());
    }
    let fields = match action {
        "request" if args["event_id"].is_string() && args["reviewer"].is_string()
            && args.get("wait_for_review").is_none_or(Value::is_boolean) =>
            &["action", "event_id", "reviewer", "evidence", "wait_for_review"][..],
        "decide" if args["review_id"].is_string() && args["passed"].is_boolean() =>
            &["action", "review_id", "passed", "evidence"][..],
        _ => return Err(deny()),
    };
    if args.as_object().ok_or_else(deny)?.keys().any(|key| !fields.contains(&key.as_str())) {
        return Err(deny());
    }
    let at = now();
    let input = json!({"op":action,"args":args,"now":at,"deadline":at + 120_000});
    let bind = || {
        if host.db.integer(GENERATION, &[])?.unwrap_or(0) != host.generation {
            return Err("control_stop".into());
        }
        host.db.text(c"SELECT d.agent FROM team_dispatch d JOIN ledger_roster r
            ON r.team_id=? AND r.agent=d.agent AND r.active=1
            WHERE d.id=? AND d.generation=? AND d.claimant_pid=? AND d.status='claimed'",
            &[Text(host.team()), Integer(dispatch), Integer(host.generation), Integer(host.owner)])
            .map_err(|_| if fixture { "no current host-bound actor" } else { "control_stop" }.into())
    };
    let persist = |wake: &Value| {
        if !fixture && action == "request" && args["wait_for_review"] != false {
            host.db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at)
                SELECT ?,agent,'waiting',? FROM team_dispatch WHERE id=?
                ON CONFLICT(team_id,agent) DO UPDATE SET state='waiting',updated_at=excluded.updated_at",
                &[Text(host.team()), Integer(at), Integer(dispatch)])?;
        }
        let target = wake["targets"][0].as_str().ok_or("missing wake target")?;
        if host.db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=? AND active=1",
            &[Text(host.team()), Text(target)])? == Some(1) && !crate::reception::blocked(&host.db, target)? {
            let mut context = wake["context"].clone();
            if !fixture { context["replyMode"] = json!("peer_message"); }
            host.db.run(c"INSERT INTO team_dispatch(generation,agent,context,status) VALUES(?,?,?,'pending')",
                &[Integer(host.generation), Text(target), Text(&context.to_string())])?;
            if host.db.integer(c"SELECT changes()", &[])? != Some(1) {
                return Err("fixture review wake was not persisted".into());
            }
        }
        Ok(())
    };
    if fixture { event_review::transact(&host.db, host.team(), &input, bind, persist) }
    else { event_review::transact_bound(&host.db, host.team(), &input, bind, persist) }
}
