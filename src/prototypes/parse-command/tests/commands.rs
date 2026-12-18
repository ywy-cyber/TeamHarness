use teamharness_parse_command::{Command, ParsedCommand, parse_command};

fn utf16(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn parse(text: &str) -> ParsedCommand {
    parse_command(&utf16(text)).unwrap()
}

#[test]
fn commands_accept_js_whitespace_but_reject_non_js_separators() {
    for whitespace in ['\t', '\n', '\u{000b}', '\u{000c}', '\r', ' ', '\u{00a0}', '\u{1680}',
        '\u{2000}', '\u{200a}', '\u{2028}', '\u{2029}', '\u{202f}', '\u{205f}', '\u{3000}', '\u{feff}'] {
        assert_eq!(parse(&format!("{whitespace}/HeLp{whitespace}")), ParsedCommand {
            raw: utf16("/HeLp"),
            command: Command::Help,
        });
    }
    for whitespace in ['\u{0085}', '\u{180e}', '\u{200b}', '\u{001c}'] {
        assert!(parse_command(&utf16(&format!("{whitespace}/help"))).is_err());
    }
}

#[test]
fn mentions_are_tail_only_and_stable_in_first_seen_order() {
    assert_eq!(parse("/add_agent @B，@A；@B @a").command,
        Command::AddAgent { agents: vec!["B".into(), "A".into(), "a".into()] });
    assert_eq!(parse("/remove_agent @A@B;;;").command,
        Command::RemoveAgent {agents: vec!["A".into(), "B".into()]});
    assert!(parse_command(&utf16(&format!("/add_agent @{}", "A".repeat(33)))).is_err());
}

#[test]
fn malformed_and_retired_spellings_are_rejected() {
    for text in ["", "/", "普通消息", "/new_task", "/event ||", "/list_agent @A",
        "/stop @A", "/add_agent", "/remove_agent no-mention", "/satisfy_task T-1 x",
        "/satisfy_task t-0001 x", "/satisfy_task T-０００１ x", "/new-task", "/team_event", "/edit"] {
        assert_eq!(parse_command(&utf16(text)).unwrap_err().code, "command", "{text}");
    }
    for text in ["/satisfy_task T-0001 done", "/new_task build @A", "/event check @B"] {
        assert!(parse_command(&utf16(text)).is_err());
    }
}
