import type { AgentTranscriptPage, TranscriptEntry } from "./harness-api";

export function processKey(dispatch: number, entry: TranscriptEntry, index: number) {
  return entry.frame === undefined ? `${dispatch}:${index}` : `${dispatch}:${entry.frame}:${entry.position}`;
}

export function mergeTranscript(previous: AgentTranscriptPage, incoming: AgentTranscriptPage, older = false): AgentTranscriptPage {
  const messages = new Map(previous.conversation?.map(entry => [entry.seq, entry]));
  for (const entry of incoming.conversation ?? []) messages.set(entry.seq, entry);
  const runs = new Map(previous.runs.map(run => [run.dispatch, run]));
  for (const run of incoming.runs) {
    const prior = runs.get(run.dispatch);
    const start = run.entries[0]?.frame;
    if (!prior || start === undefined) runs.set(run.dispatch, run);
    else {
      const entries = older ? [...run.entries, ...prior.entries.filter(entry => entry.frame! > run.entries.at(-1)!.frame!)]
        : [...prior.entries.filter(entry => entry.frame! < start), ...run.entries];
      runs.set(run.dispatch, {...run, entries});
    }
  }
  return {agent: incoming.agent, runs: [...runs.values()].sort((left, right) => left.dispatch - right.dispatch),
    conversation: [...messages.values()].sort((left, right) => left.seq! - right.seq!),
    older_cursor: older ? incoming.older_cursor : previous.older_cursor};
}

export function transcriptTimeline(runs: AgentTranscriptPage["runs"], conversation: TranscriptEntry[]) {
  const rows: Array<{key: string; entry: TranscriptEntry; dispatch?: number; first?: boolean}> = [];
  const messages = new Map(conversation.map(entry => [entry.id, entry]));
  for (const run of runs) {
    let first = true;
    run.entries.forEach((entry, index) => {
      const message = entry.message_id && messages.get(entry.message_id);
      if (message) {
        rows.push({key: `message:${message.seq}`, entry: message});
        messages.delete(message.id);
      }
      if (entry.kind === 'delivery') return;
      rows.push({key: processKey(run.dispatch, entry, index), entry, dispatch: run.dispatch, first});
      first = false;
    });
  }
  return rows;
}

export type MessageTarget = {messageId: string; seq?: number; dispatch?: number};

export async function locateMessage(target: MessageTarget, initial: AgentTranscriptPage,
  older: (cursor: string) => Promise<AgentTranscriptPage>) {
  let page = initial;
  while (true) {
    for (const run of page.runs) {
      if (target.dispatch && run.dispatch !== target.dispatch) continue;
      const receipt = run.entries.findIndex(entry => {
        if (entry.kind !== "tool_result" || !["send_message", "broadcast", "stop_working"].includes(entry.name ?? "")) return false;
        if (entry.message_id) return entry.message_id === target.messageId;
        try { return JSON.parse(entry.text)?.id === target.messageId; }
        catch { return false; }
      });
      if (receipt < 0) continue;
      const result = run.entries[receipt];
      const call = result.call_ref === undefined ? -1 : run.entries.findIndex(entry =>
        entry.kind === "tool" && entry.name === result.name && entry.call_ref === result.call_ref);
      return {page, dispatch: run.dispatch, index: call < 0 ? receipt : call};
    }
    if (!target.dispatch || !page.older_cursor) return null;
    const earliest = Number(page.older_cursor.split(".")[0]);
    if (earliest < target.dispatch) return null;
    page = await older(page.older_cursor);
  }
}
