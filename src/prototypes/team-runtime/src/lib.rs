use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ticket {
    session: String,
    agent: String,
    generation: u64,
    run: u64,
    turn: u64,
}

impl Ticket {
    pub fn agent(&self) -> &str { &self.agent }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    Request { ticket: Ticket, prompt: Option<String>, preload: Vec<String> },
    Cancel(Ticket),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Tool {
    CreateEvent(String),
    Direct { targets: Vec<String>, text: String },
    Announce(String),
    Stop,
}

pub enum Input {
    Run { agent: String, prompt: String },
    Chat(String),
    HardStop,
    Tool { ticket: Ticket, tool: Tool },
    Model { ticket: Ticket, tool: Tool },
}

#[derive(Debug, PartialEq, Eq)]
pub enum Error { UnknownSession, UnknownAgent, Busy, EmptyChat, ControlStop }

#[derive(Default, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub stopped: Vec<Ticket>,
    pub targets: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TraceKind { Started, Cancelled, Ended }

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Trace {
    pub ticket: Ticket,
    pub at: u64,
    pub kind: TraceKind,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Active {
    ticket: Ticket,
    delivered: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Conversation {
    members: Vec<String>,
    generation: u64,
    next_run: u64,
    chat: Vec<String>,
    cursor: BTreeMap<String, usize>,
    active: BTreeMap<String, Active>,
    pending: BTreeSet<String>,
    events: Vec<String>,
    speech: Vec<String>,
    directs: Vec<(Vec<String>, String)>,
    trace: Vec<Trace>,
}

impl Conversation {
    pub fn new(members: Vec<String>) -> Self {
        let mut seen = BTreeSet::new();
        let members = members.into_iter().filter(|agent| seen.insert(agent.clone())).collect();
        Self { members, generation: 0, next_run: 0, chat: vec![], cursor: BTreeMap::new(),
            active: BTreeMap::new(), pending: BTreeSet::new(), events: vec![], speech: vec![],
            directs: vec![], trace: vec![] }
    }

    pub fn generation(&self) -> u64 { self.generation }
    pub fn events(&self) -> &[String] { &self.events }
    pub fn speech(&self) -> &[String] { &self.speech }
    pub fn chat(&self) -> &[String] { &self.chat }
    pub fn trace(&self) -> &[Trace] { &self.trace }
    pub fn settled(&self) -> bool { self.active.is_empty() && self.pending.is_empty() }

    fn mark(&mut self, ticket: &Ticket, at: u64, kind: TraceKind) {
        self.trace.push(Trace { ticket: ticket.clone(), at, kind });
    }

    fn start(&mut self, session: &str, agent: String, prompt: Option<String>, now: u64, effects: &mut Vec<Effect>) {
        self.next_run += 1;
        let ticket = Ticket { session: session.into(), agent: agent.clone(), generation: self.generation,
            run: self.next_run, turn: 0 };
        let preload = self.chat[*self.cursor.get(&agent).unwrap_or(&0)..].to_vec();
        self.active.insert(agent, Active { ticket: ticket.clone(), delivered: self.chat.len() });
        self.mark(&ticket, now, TraceKind::Started);
        effects.push(Effect::Request { ticket, prompt, preload });
    }

    fn cancel(&mut self, agent: &str, now: u64, effects: &mut Vec<Effect>, receipt: &mut Receipt) {
        if let Some(old) = self.active.remove(agent) {
            self.mark(&old.ticket, now, TraceKind::Cancelled);
            effects.push(Effect::Cancel(old.ticket.clone()));
            receipt.stopped.push(old.ticket);
        }
    }

    fn all_stop(&mut self, now: u64, effects: &mut Vec<Effect>, receipt: &mut Receipt) {
        self.generation += 1;
        self.pending.clear();
        for agent in self.members.clone() {
            self.cancel(&agent, now, effects, receipt);
        }
    }

    fn guard(&self, session: &str, ticket: &Ticket) -> Result<(), Error> {
        if ticket.session != session || ticket.generation != self.generation ||
            self.active.get(&ticket.agent).is_none_or(|run| &run.ticket != ticket) {
            return Err(Error::ControlStop);
        }
        Ok(())
    }

    fn commit_tool(&mut self, tool: Tool) -> Result<(), Error> {
        match tool {
            Tool::CreateEvent(title) => self.events.push(title),
            Tool::Direct { targets, text } => {
                if targets.iter().any(|target| !self.members.contains(target)) { return Err(Error::UnknownAgent); }
                self.directs.push((targets, text));
            }
            Tool::Announce(text) => self.speech.push(text),
            Tool::Stop => (),
        }
        Ok(())
    }
}

fn mentioned(text: &str) -> BTreeSet<String> {
    text.split(|character: char| character.is_whitespace() || ",，;；".contains(character))
        .filter_map(|word| word.strip_prefix('@'))
        .map(|word| word.chars().take_while(|character| character.is_alphanumeric() || "_-".contains(*character))
            .collect::<String>().to_lowercase())
        .filter(|name| !name.is_empty())
        .collect()
}

pub fn reduce(state: &mut Conversation, session: &str, input: Input, now: u64)
    -> Result<(Receipt, Vec<Effect>), Error> {
    let mut effects = vec![];
    let mut receipt = Receipt::default();
    match input {
        Input::Run { agent, prompt } => {
            if !state.members.contains(&agent) { return Err(Error::UnknownAgent); }
            if state.active.contains_key(&agent) { return Err(Error::Busy); }
            state.start(session, agent, Some(prompt), now, &mut effects);
        }
        Input::HardStop => state.all_stop(now, &mut effects, &mut receipt),
        Input::Chat(text) => {
            let text = text.trim();
            if text.is_empty() { return Err(Error::EmptyChat); }
            let names = mentioned(text);
            let interrupted: Vec<_> = state.members.iter().filter(|agent| {
                names.contains("all") || names.contains(&agent.to_lowercase())
            }).cloned().collect();
            if !interrupted.is_empty() && interrupted.len() == state.members.len() {
                state.all_stop(now, &mut effects, &mut receipt);
            } else {
                for agent in interrupted { state.cancel(&agent, now, &mut effects, &mut receipt); }
            }
            state.chat.push(text.into());
            receipt.targets = state.members.clone();
            state.pending.extend(state.members.iter().cloned());
        }
        Input::Tool { ticket, tool } => {
            state.guard(session, &ticket)?;
            state.commit_tool(tool)?;
        }
        Input::Model { ticket, tool } => {
            state.guard(session, &ticket)?;
            let stop = tool == Tool::Stop;
            state.commit_tool(tool)?;
            let mut active = state.active.remove(&ticket.agent).expect("guard checked active run");
            if stop {
                state.cursor.insert(ticket.agent.clone(), active.delivered);
                state.mark(&ticket, now, TraceKind::Ended);
            } else {
                let preload = state.chat[active.delivered..].to_vec();
                active.delivered = state.chat.len();
                active.ticket.turn += 1;
                effects.push(Effect::Request { ticket: active.ticket.clone(), prompt: None, preload });
                state.active.insert(ticket.agent.clone(), active);
            }
        }
    }
    for agent in state.members.clone() {
        if !state.pending.contains(&agent) { continue; }
        let cursor = state.active.get(&agent).map_or_else(|| *state.cursor.get(&agent).unwrap_or(&0),
            |active| active.delivered);
        if cursor == state.chat.len() {
            state.pending.remove(&agent);
        } else if !state.active.contains_key(&agent) {
            state.pending.remove(&agent);
            state.start(session, agent, None, now, &mut effects);
        }
    }
    Ok((receipt, effects))
}

pub trait Store {
    fn conversation(&mut self, session: &str) -> Option<&mut Conversation>;
}

#[derive(Default)]
pub struct MemoryStore(pub BTreeMap<String, Conversation>);

impl Store for MemoryStore {
    fn conversation(&mut self, session: &str) -> Option<&mut Conversation> { self.0.get_mut(session) }
}

pub trait Clock { fn now(&self) -> u64; }
pub trait Executor { fn dispatch(&mut self, effect: Effect); }

pub fn apply(store: &mut impl Store, clock: &impl Clock, executor: &mut impl Executor, session: &str,
    input: Input) -> Result<Receipt, Error> {
    let state = store.conversation(session).ok_or(Error::UnknownSession)?;
    let (receipt, effects) = reduce(state, session, input, clock.now())?;
    for effect in effects { executor.dispatch(effect); }
    Ok(receipt)
}
