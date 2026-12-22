use crate::{GENERATION, Host, members, now, session_config, sqlite::Value::{Integer, Text}};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use teamharness_sqlite_new_task::Transaction;

const HELP: &str = include_str!("../../parse-command/src/help.txt");

fn roster(host: &Host<'_>) -> Result<Vec<String>, String> {
    let raw = host.db.text(c"SELECT json_group_array(agent) FROM
        (SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 ORDER BY agent)", &[Text(host.team())])?;
    serde_json::from_str(&raw).map_err(|error| error.to_string())
}

/// 成员来源 = config 预设 ∪ Agent 库 ∪ 本会话历史绑定；库内 Agent 不要求先有预设。
fn validate_members(host: &Host<'_>, agents: &[String]) -> Result<(), String> {
    let catalog = members::Catalog::load(host)?;
    for agent in agents {
        if agent.eq_ignore_ascii_case("user") || agent.eq_ignore_ascii_case("harness") {
            return Err(format!("agent: 没有已配置的 Agent 预设或库内 Agent: {agent}"));
        }
        if !catalog.valid(host, agent)? {
            return Err(format!("agent: 没有已配置的 Agent 预设或库内 Agent: {agent}"));
        }
    }
    Ok(())
}

pub(super) fn query(host: &Host<'_>, operation: &str) -> Result<Value, String> {
    host.db.immediate(|| {
        let transaction = Transaction {db: &host.db, team: host.team(), at: now()};
        if host.db.integer(GENERATION, &[])?.unwrap_or(0) != host.generation {
            return Err("control_stop".into());
        }
        let (summary, help, participants) = if operation == "list_agent" {
            let members = roster(host)?;
            let summary = format!("当前会话成员（{}）", members.len());
            let lines = members.iter().map(|agent| format!("@{agent}")).collect::<Vec<_>>().join("\n");
            let help = format!("{summary}：\n{lines}");
            (summary, help, Some(members))
        } else {
            ("原语帮助".to_owned(), HELP.trim_end_matches('\n').to_owned(), None)
        };
        transaction.stream("system", operation, "", "", &summary, &help, json!({"help":help}))?;
        let mut receipt = json!({"kind":operation,"help":help,"stopped":[],"deferred":false,"dispatched":false});
        if let Some(members) = participants {
            receipt["participants"] = json!(members);
        }
        Ok(receipt)
    })
}

pub(super) fn compact(host: &Host<'_>, text: &str) -> Result<Value, String> {
    let usage = "用法：/compact @成员1, @成员2";
    let members = roster(host)?;
    let mut targets = Vec::new();
    for arg in text.split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | '，'))
        .skip(1).filter(|arg| !arg.is_empty())
    {
        let agent = arg.strip_prefix('@').filter(|name| !name.is_empty()).ok_or(usage)?;
        if !members.iter().any(|name| name == agent) {
            return Err(format!("not_found: 队伍中没有 {agent}"));
        }
        if !targets.contains(&agent) {
            targets.push(agent);
        }
    }
    if targets.is_empty() { return Err(usage.into()); }
    let mut results = Vec::new();
    for agent in targets {
        let result = match crate::context_ops::compact(host, &json!({"agent":agent})) {
            Ok(result) => json!({"agent":agent, "status":result["status"]}),
            Err(error) => json!({"agent":agent, "status":"failed", "error":error}),
        };
        let summary = match result["status"].as_str() {
            Some("compacted") => {
                results.push(result);
                continue;
            }
            Some("not_needed") => format!("@{agent} 暂无可压缩的历史，未创建检查点"),
            _ => {
                let error = result["error"].as_str().unwrap_or("未知错误");
                let code = error.split(':').next().unwrap_or_default();
                let reason = match code {
                    "http_401" => "HTTP 401：认证失败，请检查供应商 API Key",
                    "http_402" => "HTTP 402：请检查供应商余额和额度",
                    "session_busy" => "成员正在运行或有待处理派发",
                    "agent_blocked" => "成员已暂停活动",
                    _ => code,
                };
                format!("@{agent} 上下文压缩失败：{reason}")
            }
        };
        host.db.immediate(|| {
            let transaction = Transaction {db: &host.db, team: host.team(), at: now()};
            transaction.stream("system", "compact", "", "", &summary, agent,
                json!({"agent":agent,"status":result["status"]}))
        })?;
        results.push(result);
    }
    Ok(json!({"kind":"compact","results":results,"dispatched":false,"deferred":false,"stopped":[]}))
}

pub(super) fn commanders(host: &Host<'_>, text: &str) -> Result<Value, String> {
    let mut args = text.split_whitespace().skip(1).peekable();
    let revoke = args.peek() == Some(&"revoke");
    if revoke { args.next(); }
    let usage = "用法：/commander_permission [revoke] @成员 [@成员…]；不带参数查看名单";
    let targets = args.map(|arg| arg.strip_prefix('@').filter(|name| !name.is_empty()).ok_or(usage))
        .collect::<Result<BTreeSet<_>,_>>()?;
    if revoke && targets.is_empty() { return Err(usage.into()); }
    host.db.immediate(|| {
        let members = roster(host)?;
        for agent in &targets {
            if !members.iter().any(|name| name == agent) {
                return Err(format!("not_found: 队伍中没有 {agent}"));
            }
            let key = format!("commander:{agent}");
            if revoke {
                host.db.run(c"DELETE FROM records WHERE key=?", &[Text(&key)])?;
            } else {
                host.db.run(c"INSERT OR IGNORE INTO records(key,value) VALUES (?,'true')", &[Text(&key)])?;
            }
        }
        let commanders = crate::workspace_prompt::commanders(host)?;
        let summary = format!("当前会话指挥官：{}", crate::workspace_prompt::names(&commanders));
        let transaction = Transaction {db: &host.db, team: host.team(), at: now()};
        transaction.stream("system", "commander_permission", "", "", &summary, &summary, json!({"commanders":commanders}))?;
        Ok(json!({"kind":"commander_permission","commanders":commanders,"dispatched":false,"deferred":false,"stopped":[]}))
    })
}

pub(super) fn change(host: &Host<'_>, operation: &str, raw: &str, agents: &[String]) -> Result<Value, String> {
    let adding = operation == "add_agent";
    // 大小写规则：精确匹配优先；匹配不到再大小写不敏感匹配，回显库/预设里的规范名。
    let agents: Vec<String> = if adding {
        let mut resolved = Vec::new();
        let mut seen = BTreeSet::new();
        for agent in agents {
            let canonical = members::resolve(host, agent)?;
            if seen.insert(canonical.clone()) {
                resolved.push(canonical);
            }
        }
        resolved
    } else {
        agents.to_vec()
    };
    host.db.immediate(|| {
        let transaction = Transaction {db: &host.db, team: host.team(), at: now()};
        let before = roster(host)?;
        if adding {
            validate_members(host, &agents)?;
        } else {
            if let Some(agent) = agents.iter().find(|agent| !before.contains(agent)) {
                return Err(format!("not_found: 队伍中没有 {agent}"));
            }
            if before.len() <= agents.len() {
                return Err("agent: 不能移除队伍的最后一名Agent".into());
            }
        }
        let active = before.iter().map(|member| json!(member)).collect::<Vec<_>>();
        let (_, stopped) = transaction.hard_stop(Some(host.generation), &active)?;
        let message = transaction.user_message(raw, &[])?;
        for agent in &agents {
            if adding {
                host.db.run(c"INSERT INTO ledger_roster(team_id,agent,active,joined_at) VALUES (?,?,1,?)
                    ON CONFLICT(team_id,agent) DO UPDATE SET active=1",
                    &[Text(transaction.team), Text(agent), Integer(transaction.at)])?;
                if !before.contains(agent) {
                    transaction.stream("agent_added", agent, "", "", &format!("用户把 {agent} 加入队伍"),
                        &format!("agent\n{agent}\nadded"), json!({"agent":agent}))?;
                }
            } else {
                host.db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at) VALUES (?,?,'idle',?)
                    ON CONFLICT(team_id,agent) DO UPDATE SET state='idle',updated_at=excluded.updated_at",
                    &[Text(transaction.team), Text(agent), Integer(transaction.at)])?;
                host.db.run(c"DELETE FROM records WHERE key='commander:'||?", &[Text(agent)])?;
                host.db.run(c"UPDATE ledger_roster SET active=0 WHERE team_id=? AND agent=? AND active=1",
                    &[Text(transaction.team), Text(agent)])?;
                transaction.stream("agent_removed", agent, "", "", &format!("用户把 {agent} 移出队伍"),
                    &format!("agent\n{agent}\nremoved"), json!({"agent":agent}))?;
            }
        }
        // 成员增删与会话配置在同一事务里落地：有显式配置时它就是权威，不允许两处各说各的。
        session_config::sync_agents(&host.db, host.team(), host.session())?;
        // P9：新增成员立刻在工作区里落一个空提示词，并把相对路径写回配置；已有文件不动。
        // 回执保持既有字段（外部按深比较验收），落文件结果由会话 config 读投影体现。
        let added: Vec<String> = agents.iter().filter(|agent| !before.contains(*agent)).cloned().collect();
        session_config::ensure_agent_prompts(host, &added)?;
        Ok(json!({"kind":operation,"message":message,"agents":agents,"participants":roster(host)?,
            "stopped":stopped,"deferred":false,"dispatched":false}))
    })
}
