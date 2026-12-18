use serde_json::{Value, json};

pub type Lookup<'a> = dyn Fn(&str) -> Option<&'a Value> + 'a;
pub type Failure = (&'static str, String);

pub struct Snapshot<'a> {
    pub lookup: &'a Lookup<'a>,
    pub participants: &'a [Value],
    pub team_id: &'a str,
    pub review_counter: u64,
    pub now: u64,
    pub wait_deadline: Option<u64>,
}

pub struct Plan {
    pub result: Value,
    pub writes: Vec<Write>,
    pub notify: Value,
}

pub enum Write {
    Counter(u64),
    Review(Value),
    Event(Value),
    Stream(Value),
    PutWait { agent: String, wait: Value },
    ClearWait(String),
    AgentState(Value),
}

fn fail(code: &'static str, message: impl Into<String>) -> Failure {
    (code, message.into())
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn trim(string: &str) -> &str {
    string.trim_matches(|ch| matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

impl Snapshot<'_> {
    fn get(&self, table: &str, id: &str) -> &Value {
        (self.lookup)(&format!("{table}:{id}")).unwrap_or(&Value::Null)
    }

    fn event(&self, id: &str) -> Result<&Value, Failure> {
        let event = self.get("event", id);
        if event.is_null() {
            return Err(fail("not_found", format!("事件不存在: {id}")));
        }
        Ok(event)
    }

    pub fn request(&self, actor: &str, args: &Value) -> Result<Plan, Failure> {
        if args["action"] != "request" {
            return Err(fail("arguments", "申请结项请用 team_event(action=request)"));
        }
        let reviewer = text(&args["reviewer"]);
        if !self.participants.contains(&args["reviewer"]) {
            return Err(fail("targets", format!("核查者不是队伍成员: {reviewer}")));
        }
        let requester = trim(actor);
        let reviewer = trim(reviewer);
        let proof = trim(text(&args["evidence"]));
        if requester.is_empty() || reviewer.is_empty() {
            return Err(fail("review", "申请人与核查者不能为空"));
        }
        if requester == reviewer {
            return Err(fail("self_review", "申请人不能核查自己"));
        }
        if proof.is_empty() {
            return Err(fail("evidence", "申请结项须提供证据"));
        }
        let event_id = text(&args["event_id"]);
        let mut event = self.event(event_id)?.clone();
        if !self.get("pending", event_id).is_null() {
            return Err(fail("review_pending", "该事件已有待核查申请"));
        }
        if !matches!(text(&event["status"]), "proposed" | "working") {
            return Err(fail("event", "当前事件不能申请结项"));
        }
        let counter = self.review_counter + 1;
        let id = format!("R-{counter:04}");
        let review = json!({"id":id,"team_id":self.team_id,"event_id":event_id,"requester":requester,
            "reviewer":reviewer,"evidence":proof,"verdict":"pending","note":null,"created_at":self.now,"decided_at":null});
        event["status"] = json!("review_pending");
        bump(&mut event);
        let task = self.get("task", text(&event["task_id"]));
        let stream = self.stream("review_requested", requester, &review, &event,
            format!("{requester} 申请对 {event_id} 结项，核查者 {reviewer}"),
            &[reviewer, text(&event["title"]), text(&task["title"]), proof], task);
        let mut writes = vec![Write::Counter(counter), Write::Review(review.clone()),
            Write::Event(event.clone()), Write::Stream(stream)];
        let mut result = json!({"review":review,"event":event});
        if let Some(deadline) = self.wait_deadline.filter(|_| args["wait_for_review"] != false) {
            let wait = json!({"kind":"review","ref_id":id,"deadline":deadline});
            writes.push(Write::PutWait { agent: actor.into(), wait: wait.clone() });
            result["wait"] = wait;
        }
        Ok(Plan { result, writes, notify: notification(text(&args["reviewer"]), &event) })
    }

    pub fn decide(&self, actor: &str, args: &Value) -> Result<Plan, Failure> {
        if args["action"] != "decide" {
            return Err(fail("arguments", "review_item只支持decide"));
        }
        let actor = trim(actor);
        let proof = trim(text(&args["evidence"]));
        if actor.is_empty() {
            return Err(fail("review", "核查者不能为空"));
        }
        if proof.is_empty() {
            return Err(fail("evidence", "核查结论须提供证据"));
        }
        let passed = args["passed"].as_bool().ok_or_else(|| fail("evidence", "passed须为布尔值"))?;
        let id = text(&args["review_id"]);
        let mut review = self.get("review", id).clone();
        if review.is_null() {
            return Err(fail("not_found", format!("核查不存在: {id}")));
        }
        if review["verdict"] != "pending" {
            return Err(fail("review", "该核查已结束"));
        }
        if review["reviewer"] != actor {
            return Err(fail("permission", "只有指定核查者可以裁决"));
        }
        let event_id = text(&review["event_id"]).to_owned();
        let mut event = self.event(&event_id)?.clone();
        let verdict = if passed { "passed" } else { "rejected" };
        review["verdict"] = json!(verdict);
        review["note"] = json!(proof);
        review["decided_at"] = json!(self.now);
        event["status"] = json!(if passed { "done" } else { "working" });
        bump(&mut event);
        event["closed_at"] = if passed { json!(self.now) } else { Value::Null };
        event["close_evidence"] = if passed { json!(proof) } else { Value::Null };
        let task = self.get("task", text(&event["task_id"]));
        let label = if passed { "通过" } else { "驳回" };
        let stream = self.stream("review_result", actor, &review, &event,
            format!("{actor} {label}了 {event_id} 的结项核查"),
            &[verdict, text(&event["title"]), text(&task["title"]), proof], task);
        let mut writes = vec![Write::Review(review.clone()), Write::Event(event.clone()), Write::Stream(stream)];
        let requester = text(&review["requester"]);
        let wait = self.get("wait", requester);
        if wait["kind"] == "review" && wait["ref_id"] == id {
            writes.push(Write::ClearWait(requester.into()));
            let mut state = self.get("agent", requester).clone();
            if state["state"] == "waiting" {
                state["state"] = json!("idle");
                state["updated_at"] = json!(self.now);
                writes.push(Write::AgentState(state));
            }
        }
        Ok(Plan { result: json!({"review":review,"event":event}), writes, notify: notification(requester, &event) })
    }

    fn stream(&self, kind: &str, actor: &str, review: &Value, event: &Value,
        summary: String, tail: &[&str], task: &Value) -> Value {
        let index_text = ["review", text(&review["id"]), text(&event["id"]), actor].into_iter()
            .chain(tail.iter().copied()).chain([summary.as_str()]).filter(|part| !part.is_empty())
            .collect::<Vec<_>>().join("\n");
        let mut payload = json!({"review":review,"event":event});
        if event["task_id"].is_null() || !task.is_null() {
            payload["task"] = task.clone();
        }
        let summary_utf16 = summary.encode_utf16().take(400).collect::<Vec<_>>();
        json!({"team_id":self.team_id,"kind":kind,"ref_id":review["id"],"task_id":event["task_id"],
            "event_id":event["id"],"source":actor,"summary_utf16":summary_utf16,"index_text":index_text,
            "payload":payload,"at":self.now})
    }
}

fn bump(event: &mut Value) {
    event["revision"] = json!(event["revision"].as_u64().expect("canonical event revision") + 1);
}

fn notification(target: &str, event: &Value) -> Value {
    json!({"targets":[target],"context":{"taskId":event["task_id"],"eventId":event["id"]}})
}
