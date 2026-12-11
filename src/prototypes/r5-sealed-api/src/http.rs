use super::{api, open, storage};
use serde_json::json;
use std::{
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::Path,
    time::{Duration, Instant},
};

const BODY_MAX: usize = 100_000;
const HEAD_MAX: u64 = 16_384;
const MAX_PENDING: usize = 64;
pub type Wait = Box<dyn Fn() -> Option<super::Reply>>;
type Pending = (TcpStream, Instant, Wait);
const API_HEADERS: &[(&str, &str)] = &[
    ("Cache-Control", "no-store"),
    ("X-Content-Type-Options", "nosniff"),
];
const STATIC_HEADERS: &[(&str, &str)] = &[
    ("Cache-Control", "no-store"),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
    ("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; media-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"),
];

fn response(stream: &mut TcpStream, status: u16, kind: &str, headers: &[(&str, &str)], body: &[u8]) -> io::Result<()> {
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        410 => "Gone",
        413 => "Content Too Large",
        _ => "Bad Request",
    };
    write!(stream, "HTTP/1.1 {status} {reason}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len())?;
    for (name, value) in headers {
        write!(stream, "{name}: {value}\r\n")?;
    }
    stream.write_all(b"\r\n")?;
    stream.write_all(body)
}

fn error(stream: &mut TcpStream, status: u16, code: &str, message: &str, headers: &[(&str, &str)]) -> io::Result<()> {
    let kind = if headers.is_empty() { "application/json" } else { "application/json; charset=utf-8" };
    response(stream, status, kind, headers, json!({"error":code,"message":message}).to_string().as_bytes())
}

/// 退役路由表（`docs/rust-legacy-retirement.md` §2 + `tmp/p1-retire/retirement-table.md`）。
///
/// 返回 `Some(None)` 表示该路径已退役且没有替代入口，`Some(Some(path))` 表示退役且
/// 给出了新入口，`None` 表示**未登记**，仍按原行为处理（未知路径保持 404）。
///
/// 只按路径形状判定，方法不参与：同一路径的**所有方法**都返 410。匹配前去掉查询串与
/// 末尾斜杠，因此 `/api/tasks?x=1`、`/api/tasks/` 与 `/api/tasks` 产生逐字节相同正文。
/// 未登记的嵌套形状（如 `/api/tasks/a/b`、`/api/v2/roster/x`）不在此表内，继续 404。
fn retired(endpoint: &str) -> Option<Option<&'static str>> {
    let parts: Vec<&str> = request_path(endpoint).split('/').filter(|part| !part.is_empty()).collect();
    match parts.as_slice() {
        // 旧表层读路由（11 项）：config 无替代，其余给新 API 入口。
        ["api", "config"] => Some(None),
        ["api", "ready"] => Some(Some("/api/v2/state")),

        // 旧 tasks 写路由（19 项）先于集合/详情匹配，避免 `/:id` 吞掉子动作。
        ["api", "tasks", _, "run"] => Some(Some("/api/v2/run")),
        ["api", "tasks", _, "control"] => Some(Some("/api/v2/stop")),
        ["api", "tasks", _, "discuss" | "submit" | "accept"] => Some(Some("/api/v2/chat")),
        ["api", "tasks", _, "items", _, "accept" | "rework"] => Some(Some("/api/v2/chat")),
        ["api", "tasks"] | ["api", "tasks", _] => Some(Some("/api/v2/state")),

        // 旧 sessions 读写路由。
        ["api", "sessions", _, "reconcile"] => Some(None),
        ["api", "sessions", _, "prompt"] => Some(Some("/api/v2/conversations/:id/chat")),
        ["api", "sessions", _, "control"] => Some(Some("/api/v2/conversations/:id/stop")),
        ["api", "sessions"] => Some(Some("/api/v2/conversations")),
        ["api", "sessions", _] => Some(Some("/api/v2/conversations/:id/state")),

        // 旧 team 读写路由。
        ["api", "team", _, "decisions" | "chat"] => Some(Some("/api/v2/chat")),
        ["api", "team", _, "reply"] => Some(None),
        ["api", "team", "open"] => Some(None),
        ["api", "team"] | ["api", "team", _] => Some(Some("/api/v2/state")),

        // V2 短入口：默认会话短前缀。
        ["api", "v2", "roster"] => Some(Some("/api/v2/state")),
        ["api", "v2", "tasks"] | ["api", "v2", "tasks", _]
        | ["api", "v2", "events"] | ["api", "v2", "events", _]
        | ["api", "v2", "messages"] | ["api", "v2", "messages", _] => Some(Some("/api/v2/state")),

        // V2 短入口：显式作用域（`default` 或保存会话），按形状覆盖整套短资源。
        ["api", "v2", "conversations", _, "roster"] => Some(Some("/api/v2/state")),
        ["api", "v2", "conversations", _, "tasks" | "events" | "messages"] => Some(Some("/api/v2/state")),
        ["api", "v2", "conversations", _, "tasks" | "events" | "messages", _] => Some(Some("/api/v2/state")),

        _ => None,
    }
}

/// 去掉查询串与末尾斜杠后的请求路径；用于路由判定和 410 正文，保证同一路径正文稳定。
fn request_path(endpoint: &str) -> &str {
    let path = endpoint.split('?').next().unwrap_or(endpoint);
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() { "/" } else { trimmed }
}

/// 退役统一错误体：410 Gone + 固定键序 `error → message → replacement` + 固定文案模板。
///
/// `message` 中的方法强制大写、路径为去掉查询串后的请求路径；`replacement` 为字符串或
/// `null`。正文由 `serde_json` 序列化，同一请求逐字节稳定；连接关闭，不依赖 chunked。
fn retired_body(message: &str, replacement: Option<&str>) -> String {
    json!({"error":"retired","message":message,"replacement":replacement}).to_string()
}

fn retired_response(stream: &mut TcpStream, method: &str, endpoint: &str, replacement: Option<&'static str>) -> io::Result<()> {
    let message = format!(
        "旧入口已退役：{} {}。请改用 Web 前端或新 API（{}）。",
        method.to_ascii_uppercase(),
        request_path(endpoint),
        replacement.unwrap_or("无替代路径"),
    );
    let body = retired_body(&message, replacement);
    response(stream, 410, "application/json; charset=utf-8", API_HEADERS, body.as_bytes())
}

fn body_error(body: &[u8], syntax: &serde_json::Error) -> String {
    let text = String::from_utf8_lossy(body);
    if syntax.is_eof() && text.trim_end().ends_with('{') {
        let position = text.encode_utf16().count();
        let line = text.bytes().filter(|byte| *byte == b'\n').count() + 1;
        let column = text.rsplit('\n').next().unwrap_or("").encode_utf16().count() + 1;
        return format!("Expected property name or '}}' in JSON at position {position} (line {line} column {column})");
    }
    syntax.to_string()
}

fn asset(directory: &Path, web: &Path, url: &str) -> Option<(Vec<u8>, &'static str)> {
    let pathname = url.split('?').next()?;
    let root = fs::canonicalize(web).ok()?;
    if !root.starts_with(directory) && root != web {
        return None;
    }
    let mut encoded = pathname.trim_start_matches('/').replace('+', "%2B");
    if encoded.is_empty() {
        encoded = "index.html".into();
    }
    let decoded = String::from_utf8(super::decode(&encoded)).ok()?;
    let relative = Path::new(&decoded);
    if relative.components().any(|part| !matches!(part, std::path::Component::Normal(_))) {
        return None;
    }
    let path = root.join(relative);
    let mut candidates = vec![path.clone()];
    if path.extension().is_none() {
        candidates.extend([path.with_extension("html"), path.join("index.html")]);
    }
    for candidate in candidates {
        let Ok(real) = fs::canonicalize(candidate) else { continue; };
        if !real.starts_with(&root) || !real.is_file() {
            continue;
        }
        let kind = match real.extension().and_then(|value| value.to_str()) {
            Some("html") => "text/html; charset=utf-8",
            Some("js") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("json") => "application/json; charset=utf-8",
            Some("png") => "image/png",
            Some("svg") => "image/svg+xml",
            Some("ico") => "image/x-icon",
            Some("woff2") => "font/woff2",
            _ => "application/octet-stream",
        };
        return fs::read(real).ok().map(|body| (body, kind));
    }
    None
}

fn api_response(stream: &mut TcpStream, reply: super::Reply) -> io::Result<()> {
    match reply {
        Ok(value) => response(stream, 200, "application/json; charset=utf-8", API_HEADERS, value.to_string().as_bytes()),
        // 退役错误码的兜底映射：`retired → 410`，不得落进 400。路径级退役在 `handle`
        // 中先于请求体解析拦截；这里覆盖将来 handler/等待结果直接返回 `retired` 的情况。
        Err((code, message)) if code == "retired" => {
            response(stream, 410, "application/json; charset=utf-8", API_HEADERS, retired_body(&message, None).as_bytes())
        }
        Err((code, message)) => error(stream, if code == "not_found" {404} else {400}, code, &message, API_HEADERS),
    }
}

fn handle(directory: &Path, web: &Path, host: &str, mut stream: TcpStream, pending: &mut Vec<Pending>,
    apply: &mut impl FnMut(&str, &str, serde_json::Value, &mut Option<Wait>) -> super::Reply) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut head = (&mut reader).take(HEAD_MAX);
    let mut request = String::new();
    head.read_line(&mut request)?;
    let words: Vec<_> = request.split_whitespace().collect();
    let [method, endpoint, "HTTP/1.1" | "HTTP/1.0"] = words.as_slice() else {
        return error(&mut stream, 400, "request", "无效 HTTP 请求行", &[]);
    };
    if !endpoint.starts_with('/') || endpoint.starts_with("//") {
        return error(&mut stream, 400, "request", "无效请求路径", &[]);
    }
    let mut headers = std::collections::BTreeMap::new();
    loop {
        let mut line = String::new();
        if head.read_line(&mut line)? == 0 {
            return error(&mut stream, 400, "request", "HTTP 请求头不完整或过大", &[]);
        }
        if line == "\r\n" || line == "\n" { break; }
        let Some((name, value)) = line.split_once(':') else {
            return error(&mut stream, 400, "request", "无效 HTTP 请求头", &[]);
        };
        if headers.insert(name.to_ascii_lowercase(), value.trim().to_owned()).is_some()
            && matches!(name.to_ascii_lowercase().as_str(), "host" | "content-length" | "transfer-encoding" | "origin")
        {
            return error(&mut stream, 400, "request", "重复 HTTP 请求头", &[]);
        }
    }
    if headers.get("host").map(String::as_str) != Some(host) {
        return error(&mut stream, 400, "host", "仅接受已配置本机Host", &[]);
    }
    if headers.get("origin").is_some_and(|origin| !origin.is_empty() && *origin != format!("http://{host}")) {
        return error(&mut stream, 400, "origin", "拒绝跨站请求", &[]);
    }
    // 退役判定先于请求体解析：请求体缺失、非法或超限时同样返 410，绝不复刻 200 空体。
    if let Some(replacement) = retired(*endpoint) {
        return retired_response(&mut stream, *method, *endpoint, replacement);
    }
    if headers.contains_key("transfer-encoding") {
        return error(&mut stream, 400, "request", "隔离候选仅接受 Content-Length", &[]);
    }
    let length = headers.get("content-length").map_or(Ok(0), |value| value.parse::<usize>());
    let Ok(length) = length else {
        return error(&mut stream, 400, "request", "无效 Content-Length", &[]);
    };
    if length > BODY_MAX {
        return error(&mut stream, 400, "body_limit", "请求体过大", &[]);
    }
    if endpoint.starts_with("/api/") {
        let mut body = vec![0; length];
        reader.read_exact(&mut body)?;
        let body = if body.is_empty() { json!({}) } else {
            match serde_json::from_slice(&body) {
                Ok(value) => value,
                Err(syntax) => return error(&mut stream, 400, "SyntaxError", &body_error(&body, &syntax), &[]),
            }
        };
        if pending.len() >= MAX_PENDING && *method == "POST"
            && endpoint.split('?').next().is_some_and(|path| path.trim_end_matches('/').ends_with("/run")) {
            return error(&mut stream, 400, "runtime_busy", "正在等待的手动运行过多", API_HEADERS);
        }
        let mut wait = None;
        let reply = apply(method, endpoint, body, &mut wait);
        if let (true, Some(wait)) = (reply.is_ok(), wait) {
            pending.push((stream, Instant::now() + Duration::from_secs(300), wait));
            return Ok(());
        }
        return api_response(&mut stream, reply);
    }
    if *method == "GET" {
        if let Some((body, kind)) = asset(directory, web, endpoint) {
            return response(&mut stream, 200, kind, STATIC_HEADERS, &body);
        }
    }
    response(&mut stream, 404, "text/plain; charset=utf-8", &[], "前端尚未构建。请先执行：pnpm --dir src/interfaces/web build".as_bytes())
}

pub fn serve_sealed(directory: &Path) -> Result<(), (&'static str, String)> {
    open(&directory.join("catalog.sqlite"))?;
    serve(directory, |method, endpoint, _body| api(directory, method, endpoint))
}

pub fn serve(directory: &Path, mut apply: impl FnMut(&str, &str, serde_json::Value) -> super::Reply) -> Result<(), (&'static str, String)> {
    serve_until(directory, |method, endpoint, body, _| apply(method, endpoint, body), || false, false)
}

pub fn serve_until(
    directory: &Path,
    apply: impl FnMut(&str, &str, serde_json::Value, &mut Option<Wait>) -> super::Reply,
    shutdown: impl Fn() -> bool,
    interruptible: bool,
) -> Result<(), (&'static str, String)> {
    serve_bound(directory, &directory.join("web/out"), bind_loopback(0)?, apply, shutdown, interruptible)
}

pub fn bind_loopback(port: u16) -> Result<TcpListener, (&'static str, String)> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(storage)
}

pub fn serve_bound(
    directory: &Path,
    web: &Path,
    listener: TcpListener,
    mut apply: impl FnMut(&str, &str, serde_json::Value, &mut Option<Wait>) -> super::Reply,
    shutdown: impl Fn() -> bool,
    interruptible: bool,
) -> Result<(), (&'static str, String)> {
    let address = listener.local_addr().map_err(storage)?;
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "{}", json!({"address":address.to_string()})).map_err(storage)?;
    stdout.flush().map_err(storage)?;
    drop(stdout);
    let mut pending: Vec<Pending> = Vec::new();
    while !shutdown() {
        pending.retain_mut(|(stream, deadline, wait)| {
            let reply = wait().or_else(|| (Instant::now() >= *deadline).then(|| {
                Err(("runtime_outcome_unknown", "等待手动运行结果超时".into()))
            }));
            if let Some(reply) = reply {
                let _ = api_response(stream, reply);
                false
            } else {
                true
            }
        });
        listener.set_nonblocking(interruptible || !pending.is_empty()).map_err(storage)?;
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false).map_err(storage)?;
                let _ = handle(directory, web, &address.to_string(), stream, &mut pending, &mut apply);
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock =>
                std::thread::sleep(Duration::from_millis(10)),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(storage(error)),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::Cell;
    use std::thread;

    struct Raw {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
        calls: usize,
    }

    impl Raw {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
        }

        fn text(&self) -> &str {
            std::str::from_utf8(&self.body).expect("utf-8 body")
        }
    }

    /// 用真实 TCP 回环（`127.0.0.1:0` 随机端口）驱动 `handle`，不走进程、不占 8765/59431。
    fn exchange(method: &str, target: &str, body: Option<&str>) -> Raw {
        let listener = bind_loopback(0).expect("loopback listener");
        let address = listener.local_addr().expect("local address").to_string();
        let mut request = format!("{method} {target} HTTP/1.1\r\nHost: {address}\r\n");
        if let Some(body) = body {
            request.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        request.push_str("Connection: close\r\n\r\n");
        if let Some(body) = body {
            request.push_str(body);
        }
        let client_address = address.clone();
        let client = thread::spawn(move || {
            let mut stream = TcpStream::connect(client_address).expect("connect");
            stream.write_all(request.as_bytes()).expect("write request");
            let mut response = Vec::new();
            stream.read_to_end(&mut response).expect("read response");
            response
        });
        let (stream, _) = listener.accept().expect("accept");
        let calls = Cell::new(0usize);
        let mut apply = |_method: &str, endpoint: &str, _body: serde_json::Value,
                         _wait: &mut Option<Wait>| -> super::super::Reply {
            calls.set(calls.get() + 1);
            match request_path(endpoint) {
                "/api/v2/state" => Ok(json!({"ok":true})),
                "/api/v2/conversations" => Ok(json!({"sessions":[]})),
                "/api/v2/conversations/default" => Ok(json!({"id":"default"})),
                "/api/v2/conversations/default/state" => Ok(json!({"state":"default"})),
                "/api/v2/conversations/default/trace" => Ok(json!({"events":[]})),
                "/api/v2/conversations/default/agents/甲/role" => Ok(json!({"role":"member"})),
                "/api/v2/conversations/00000000-0000-4000-8000-000000000000" => Ok(json!({"id":"saved"})),
                "/api/v2/conversations/00000000-0000-4000-8000-000000000000/state" => Ok(json!({"state":"saved"})),
                "/api/v2/chat" => Ok(json!({"accepted":true})),
                _ => Err(("not_found", "未实现的API方法或路径".into())),
            }
        };
        let mut pending = Vec::new();
        handle(Path::new("/nonexistent"), Path::new("/nonexistent/web"), &address, stream,
            &mut pending, &mut apply).expect("handle");
        let bytes = client.join().expect("client thread");
        let split = bytes.windows(4).position(|window| window == b"\r\n\r\n").expect("header terminator");
        let head = std::str::from_utf8(&bytes[..split]).expect("utf-8 head");
        let mut lines = head.split("\r\n");
        let status = lines.next().expect("status line").split(' ').nth(1).expect("status")
            .parse().expect("numeric status");
        let headers = lines.map(|line| {
            let (name, value) = line.split_once(':').expect("header");
            (name.to_ascii_lowercase(), value.trim().to_owned())
        }).collect();
        let raw = Raw { status, headers, body: bytes[split + 4..].to_vec(), calls: calls.get() };
        println!("HTTP {} {} -> {} ({} bytes, apply calls {}) | {}", method, target, raw.status,
            raw.body.len(), raw.calls, raw.text());
        raw
    }

    fn assert_retired_headers(raw: &Raw) {
        assert_eq!(raw.header("content-type"), Some("application/json; charset=utf-8"));
        assert_eq!(raw.header("cache-control"), Some("no-store"));
        assert_eq!(raw.header("x-content-type-options"), Some("nosniff"));
        assert_eq!(raw.header("connection"), Some("close"));
        let length = raw.body.len().to_string();
        assert_eq!(raw.header("content-length"), Some(length.as_str()));
    }

    #[test]
    fn retired_table_covers_every_documented_route_and_leaves_new_routes_alone() {
        let state = Some("/api/v2/state");
        let cases: &[(&str, Option<&str>)] = &[
            // 旧表层读路由 11 项。
            ("/api/config", None),
            ("/api/ready", state),
            ("/api/tasks", state),
            ("/api/tasks/T-0001", state),
            ("/api/tasks/不存在的任务", state),
            ("/api/sessions", Some("/api/v2/conversations")),
            ("/api/sessions/00000000-0000-4000-8000-000000000000", Some("/api/v2/conversations/:id/state")),
            ("/api/sessions/不存在的会话", Some("/api/v2/conversations/:id/state")),
            ("/api/team/T-0001", state),
            ("/api/team/不存在的交互", state),
            ("/api/team", state),
            // 旧写路由 19 项（含与读路由重叠的路径）。
            ("/api/tasks/T-0001/run", Some("/api/v2/run")),
            ("/api/tasks/T-0001/discuss", Some("/api/v2/chat")),
            ("/api/tasks/T-0001/submit", Some("/api/v2/chat")),
            ("/api/tasks/T-0001/accept", Some("/api/v2/chat")),
            ("/api/tasks/T-0001/control", Some("/api/v2/stop")),
            ("/api/tasks/T-0001/items/I-0001/accept", Some("/api/v2/chat")),
            ("/api/tasks/T-0001/items/I-0001/rework", Some("/api/v2/chat")),
            ("/api/sessions/00000000-0000-4000-8000-000000000000/prompt", Some("/api/v2/conversations/:id/chat")),
            ("/api/sessions/00000000-0000-4000-8000-000000000000/control", Some("/api/v2/conversations/:id/stop")),
            ("/api/sessions/00000000-0000-4000-8000-000000000000/reconcile", None),
            ("/api/team/open", None),
            ("/api/team/T-0001/reply", None),
            ("/api/team/T-0001/decisions", Some("/api/v2/chat")),
            ("/api/team/T-0001/chat", Some("/api/v2/chat")),
            // V2 短入口 22 项（含 3 项空体）。
            ("/api/v2/roster", state),
            ("/api/v2/tasks", state),
            ("/api/v2/tasks/T-0001", state),
            ("/api/v2/tasks/不存在的任务", state),
            ("/api/v2/events", state),
            ("/api/v2/events/不存在的任务", state),
            ("/api/v2/messages", state),
            ("/api/v2/messages/不存在的消息", state),
            ("/api/v2/messages/M-0001", state),
            ("/api/v2/conversations/default/roster", state),
            ("/api/v2/conversations/default/tasks", state),
            ("/api/v2/conversations/default/tasks/T-0001", state),
            ("/api/v2/conversations/default/events", state),
            ("/api/v2/conversations/default/messages", state),
            ("/api/v2/conversations/default/messages/M-0001", state),
            ("/api/v2/conversations/00000000-0000-4000-8000-000000000000/roster", state),
            ("/api/v2/conversations/00000000-0000-4000-8000-000000000000/tasks", state),
            ("/api/v2/conversations/00000000-0000-4000-8000-000000000000/tasks/T-0001", state),
            ("/api/v2/conversations/00000000-0000-4000-8000-000000000000/events", state),
            ("/api/v2/conversations/00000000-0000-4000-8000-000000000000/messages", state),
            ("/api/v2/conversations/00000000-0000-4000-8000-000000000000/events/E-0001", state),
            ("/api/v2/conversations/00000000-0000-4000-8000-000000000000/messages/M-0001", state),
        ];
        for (path, expected) in cases {
            assert_eq!(retired(path), Some(*expected), "退役表漏项或替代入口不符：{path}");
        }
        // 未登记路径必须不被吞成 410。
        for path in [
            "/api/v2/state", "/api/v2/trace", "/api/v2/view", "/api/v2/chat", "/api/v2/run",
            "/api/v2/stop", "/api/v2/agent-library",
            "/api/v2/conversations", "/api/v2/conversations/default",
            "/api/v2/conversations/default/state", "/api/v2/conversations/default/trace",
            "/api/v2/conversations/default/agents/甲/role",
            "/api/v2/conversations/00000000-0000-4000-8000-000000000000",
            "/api/v2/conversations/00000000-0000-4000-8000-000000000000/state",
            "/api/v2/conversations/00000000-0000-4000-8000-000000000000/trace",
            "/api/v2/conversations/00000000-0000-4000-8000-000000000000/chat",
            "/api/v2/conversations/00000000-0000-4000-8000-000000000000/permission",
            "/api/chat", "/api", "/api/nope", "/does-not-exist",
            "/api/tasks/T-0001/unknown", "/api/tasks/T-0001/items/I-0001/unknown",
            "/api/sessions/00000000-0000-4000-8000-000000000000/unknown",
            "/api/team/T-0001/unknown", "/api/v2/roster/x", "/api/v2/tasks/T-0001/extra",
            "/api/v2/conversations/00000000-0000-4000-8000-000000000000/roster/I-0001",
        ] {
            assert_eq!(retired(path), None, "未登记路径不应退役：{path}");
        }
    }

    #[test]
    fn retired_routes_return_410_with_fixed_body_and_never_200_empty() {
        let cases = [
            ("GET", "/api/config", None,
             "{\"error\":\"retired\",\"message\":\"旧入口已退役：GET /api/config。请改用 Web 前端或新 API（无替代路径）。\",\"replacement\":null}"),
            ("GET", "/api/tasks", None,
             "{\"error\":\"retired\",\"message\":\"旧入口已退役：GET /api/tasks。请改用 Web 前端或新 API（/api/v2/state）。\",\"replacement\":\"/api/v2/state\"}"),
            ("POST", "/api/sessions", Some("{}"),
             "{\"error\":\"retired\",\"message\":\"旧入口已退役：POST /api/sessions。请改用 Web 前端或新 API（/api/v2/conversations）。\",\"replacement\":\"/api/v2/conversations\"}"),
            ("POST", "/api/tasks/T-0001/discuss", Some("{"),
             "{\"error\":\"retired\",\"message\":\"旧入口已退役：POST /api/tasks/T-0001/discuss。请改用 Web 前端或新 API（/api/v2/chat）。\",\"replacement\":\"/api/v2/chat\"}"),
            ("DELETE", "/api/tasks/T-0001", None,
             "{\"error\":\"retired\",\"message\":\"旧入口已退役：DELETE /api/tasks/T-0001。请改用 Web 前端或新 API（/api/v2/state）。\",\"replacement\":\"/api/v2/state\"}"),
            ("PUT", "/api/config", Some("not-json"),
             "{\"error\":\"retired\",\"message\":\"旧入口已退役：PUT /api/config。请改用 Web 前端或新 API（无替代路径）。\",\"replacement\":null}"),
            ("GET", "/api/v2/tasks/M-0001", None,
             "{\"error\":\"retired\",\"message\":\"旧入口已退役：GET /api/v2/tasks/M-0001。请改用 Web 前端或新 API（/api/v2/state）。\",\"replacement\":\"/api/v2/state\"}"),
            ("GET", "/api/v2/conversations/default/messages/M-0001", None,
             "{\"error\":\"retired\",\"message\":\"旧入口已退役：GET /api/v2/conversations/default/messages/M-0001。请改用 Web 前端或新 API（/api/v2/state）。\",\"replacement\":\"/api/v2/state\"}"),
        ];
        for (method, target, body, expected) in cases {
            let raw = exchange(method, target, body);
            assert_eq!(raw.status, 410, "{method} {target}");
            assert!(!raw.body.is_empty(), "410 不得是空体：{target}");
            assert_eq!(raw.text(), expected, "410 正文必须逐字节匹配：{target}");
            assert_eq!(raw.calls, 0, "退役路径不得进入业务分发：{target}");
            assert_retired_headers(&raw);
        }
        let first = exchange("GET", "/api/tasks", None);
        let second = exchange("GET", "/api/tasks", None);
        assert_eq!(first.status, 410);
        assert_eq!(first.body, second.body, "同一路径 410 正文必须逐字节稳定");
    }

    #[test]
    fn query_string_and_trailing_slash_do_not_change_retired_body() {
        let base = exchange("GET", "/api/tasks", None);
        assert_eq!(base.status, 410);
        for target in ["/api/tasks?limit=2&after=0", "/api/tasks/", "/api/tasks/?limit=2"] {
            let raw = exchange("GET", target, None);
            assert_eq!(raw.status, 410, "{target}");
            assert_eq!(raw.body, base.body, "查询串/末尾斜杠不得改变正文：{target}");
            assert_eq!(raw.calls, 0);
            assert_retired_headers(&raw);
        }
        let lower = exchange("get", "/api/tasks", None);
        assert_eq!(lower.status, 410);
        assert_eq!(lower.text(), base.text(), "方法大小写不得改变正文（方法统一大写）");
    }

    #[test]
    fn unknown_paths_stay_404_and_are_not_rewritten_to_410_or_200() {
        for target in [
            "/api/nope", "/api/chat", "/api/tasks/T-0001/unknown",
            "/api/sessions/00000000-0000-4000-8000-000000000000/unknown",
            "/api/team/T-0001/unknown", "/api/v2/roster/x", "/api/v2/tasks/T-0001/extra",
        ] {
            let raw = exchange("GET", target, None);
            assert_eq!(raw.status, 404, "{target}");
            assert_eq!(raw.text(), "{\"error\":\"not_found\",\"message\":\"未实现的API方法或路径\"}", "{target}");
            assert_eq!(raw.calls, 1, "未知路径仍应进入业务分发：{target}");
            assert_eq!(raw.header("content-type"), Some("application/json; charset=utf-8"));
        }
    }

    #[test]
    fn retained_new_api_paths_still_dispatch_and_return_200() {
        for (method, target, expected) in [
            ("GET", "/api/v2/state", "{\"ok\":true}"),
            ("GET", "/api/v2/conversations", "{\"sessions\":[]}"),
            ("GET", "/api/v2/conversations/default", "{\"id\":\"default\"}"),
            ("GET", "/api/v2/conversations/default/state", "{\"state\":\"default\"}"),
            ("GET", "/api/v2/conversations/default/trace", "{\"events\":[]}"),
            ("GET", "/api/v2/conversations/default/agents/甲/role", "{\"role\":\"member\"}"),
            ("GET", "/api/v2/conversations/00000000-0000-4000-8000-000000000000/state",
             "{\"state\":\"saved\"}"),
            ("POST", "/api/v2/chat", "{\"accepted\":true}"),
        ] {
            let raw = exchange(method, target, if method == "POST" { Some("{}") } else { None });
            assert_eq!(raw.status, 200, "{method} {target}");
            assert_eq!(raw.text(), expected, "{method} {target}");
            assert_eq!(raw.calls, 1, "未退役路径必须进入业务分发：{method} {target}");
            assert_eq!(raw.header("content-type"), Some("application/json; charset=utf-8"));
            assert_eq!(raw.header("cache-control"), Some("no-store"));
        }
    }

    #[test]
    fn retired_error_code_is_410_not_400_and_keeps_key_order() {
        let expected = "{\"error\":\"retired\",\"message\":\"旧入口已退役：GET /x。\",\"replacement\":null}";
        assert_eq!(retired_body("旧入口已退役：GET /x。", None), expected);
        let listener = bind_loopback(0).expect("loopback listener");
        let address = listener.local_addr().expect("local address").to_string();
        let client = thread::spawn(move || {
            let mut stream = TcpStream::connect(address).expect("connect");
            let mut response = Vec::new();
            stream.read_to_end(&mut response).expect("read response");
            response
        });
        let (mut stream, _) = listener.accept().expect("accept");
        api_response(&mut stream, Err(("retired", "旧入口已退役：GET /x。".into()))).expect("api response");
        drop(stream);
        let bytes = client.join().expect("client thread");
        let split = bytes.windows(4).position(|window| window == b"\r\n\r\n").expect("header terminator");
        assert!(std::str::from_utf8(&bytes[..split]).expect("head").starts_with("HTTP/1.1 410 Gone\r\n"));
        assert_eq!(std::str::from_utf8(&bytes[split + 4..]).expect("body"), expected);
        println!("HTTP retired error code -> 410 | {expected}");
    }
}
