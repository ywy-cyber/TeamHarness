use regex::Regex;
use serde::Serialize;
use std::collections::HashSet;
use std::sync::LazyLock;

const SPACE: &str = r"[\x09-\x0d\x20\u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
const MEMBER: &str = r"[A-Za-z0-9_\-\u{4e00}-\u{9fa5}]{1,32}";
const SEPARATOR: &str = "[ \t,，;；]";
const HELP: &str = include_str!("help.txt");
const SURROGATE_BASE: u32 = 0xf0000;

static TRIM: LazyLock<Regex> = LazyLock::new(|| regex(format!(r"\A{SPACE}+|{SPACE}+\z")));
static HEAD: LazyLock<Regex> =
    LazyLock::new(|| regex(format!(r"\A/([A-Za-z_]+)(?:{SPACE}+((?s:.*)))?\z")));
static TAIL: LazyLock<Regex> =
    LazyLock::new(|| regex(format!(r"(?:{SEPARATOR}*@{MEMBER})+{SEPARATOR}*\z")));
static MENTION: LazyLock<Regex> = LazyLock::new(|| regex(format!(r"@({MEMBER})")));
static SEPARATORS_AT_END: LazyLock<Regex> = LazyLock::new(|| regex(format!(r"{SEPARATOR}+\z")));

fn regex(pattern: String) -> Regex {
    Regex::new(&pattern).expect("valid command parser pattern")
}

fn trim(text: &str) -> &str {
    let mut matches = TRIM.find_iter(text);
    match matches.next() {
        Some(first) if first.start() == 0 => {
            &text[first.end()..matches.next().map_or(text.len(), |last| last.start())]
        }
        Some(last) => &text[..last.start()],
        None => text,
    }
}

fn units(text: &str) -> Vec<u16> {
    text.chars()
        .map(|character| {
            let scalar = character as u32;
            if scalar >= SURROGATE_BASE {
                (scalar - SURROGATE_BASE + 0xd800) as u16
            } else {
                scalar as u16
            }
        })
        .collect()
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ParsedCommand {
    pub raw: Vec<u16>,
    #[serde(flatten)]
    pub command: Command,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "name", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum Command {
    Help,
    ListAgent,
    Stop,
    AddAgent { agents: Vec<String> },
    RemoveAgent { agents: Vec<String> },
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct CommandError {
    pub code: &'static str,
    pub message: String,
}

fn error(message: impl Into<String>) -> CommandError {
    CommandError { code: "command", message: message.into() }
}

fn detach_mentions(text: &str) -> (Vec<String>, &str) {
    let Some(tail) = TAIL.find(text) else {
        return (Vec::new(), trim(text));
    };
    let mut seen = HashSet::new();
    let agents = MENTION
        .captures_iter(tail.as_str())
        .map(|capture| capture.get(1).unwrap().as_str())
        .filter(|agent| seen.insert(*agent))
        .map(str::to_owned)
        .collect();
    let prefix = &text[..tail.start()];
    let rest = SEPARATORS_AT_END.find(prefix).map_or(prefix, |suffix| &prefix[..suffix.start()]);
    (agents, trim(rest))
}

pub fn parse_command(input: &[u16]) -> Result<ParsedCommand, CommandError> {
    let text: String = input.iter().map(|&unit| {
        let scalar = if (0xd800..=0xdfff).contains(&unit) {
            SURROGATE_BASE + u32::from(unit - 0xd800)
        } else {
            u32::from(unit)
        };
        char::from_u32(scalar).unwrap()
    }).collect();
    let raw = trim(&text);
    if !raw.starts_with('/') {
        return Err(error("不是原语命令"));
    }
    let head = HEAD.captures(raw).ok_or_else(|| error("原语命令格式不合法"))?;
    let name = head[1].to_ascii_lowercase();
    let body = head.get(2).map_or("", |capture| trim(capture.as_str()));
    let command = match name.as_str() {
        "help" => Command::Help,
        "list_agent" | "stop" => {
            if !body.is_empty() {
                return Err(error(format!("用法：/{name}")));
            }
            if name == "stop" { Command::Stop } else { Command::ListAgent }
        }
        "add_agent" | "remove_agent" => {
            let (agents, _) = detach_mentions(body);
            if agents.is_empty() {
                return Err(error(format!("用法：/{name} @Agent")));
            }
            if name == "add_agent" { Command::AddAgent { agents } } else { Command::RemoveAgent { agents } }
        }
        _ => return Err(error(format!("未知原语：/{name}\n可用命令：\n{}", HELP.trim_end_matches('\n')))),
    };
    Ok(ParsedCommand { raw: units(raw), command })
}
