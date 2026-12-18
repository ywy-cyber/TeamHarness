import type { DirectMessage, HarnessState } from "@/lib/harness-api";
import { labels, parseReport } from "./message-content";

export const channels: Record<string, string> = {
  user: "用户消息", speech: "向用户广播", team_broadcast: "团队广播", private_user: "私信用户",
  direct: "点对点", reply: "点对点回复", confirmation: "向用户提问", answer: "问题答复",
};
export const categories = { ...channels, chat: labels.chat, update: labels.update, stop: "暂停工作",
  request: labels.request, feedback: labels.feedback, proposal: labels.proposal, decision: labels.decision, question: "队友间提问" };

function questionEvents(state: HarnessState): DirectMessage[] {
  const events: DirectMessage[] = [];
  for (const item of state.questions ?? []) {
    const goal_ids = item.goal ? [item.goal] : [];
    events.push({id: item.id, kind: "confirmation", source: item.agent, targets: [], goal_ids,
      created_at: item.created_at, body: `${item.id} · ${item.question}\n${item.background}`});
    if (item.answer) events.push({id: `${item.id}:answer`, kind: "answer", source: item.automatic ? "系统" : "用户",
      targets: [item.agent], goal_ids, reply_to: item.id, created_at: item.answered_at ?? item.created_at, body: item.answer});
  }
  return events;
}

export function isPlainEvent(kind: string) {
  return ["user", "confirmation", "answer"].includes(kind);
}

export function filterEvents(state: HarnessState, selected: string[], input: string) {
  const agents = new Set<string>();
  const goals = new Set<string>();
  const invalid: number[] = [];
  const members = new Set(state.participants);
  const events = [...state.messages, ...questionEvents(state)];
  for (const message of events) {
    if (message.kind !== "user" && message.kind !== "answer") members.add(message.source);
    message.targets.forEach(target => members.add(target));
  }
  input.split("\n").forEach((line, index) => {
    const value = line.trim();
    if (!value) return;
    const agent = /^@([^@\s/]+)$/.exec(value)?.[1];
    const goal = /^\/goal\s+(G-\d+)$/i.exec(value)?.[1].toUpperCase();
    if (agent && members.has(agent)) agents.add(agent);
    else if (goal && state.goals?.some(item => item.id === goal)) goals.add(goal);
    else invalid.push(index + 1);
  });
  const messages = invalid.length ? [] : events.filter(message => {
    if (selected.length && !selected.includes(message.kind) &&
      !(selected.includes("stop") && message.external_id?.startsWith("stop:"))) {
      const report = !isPlainEvent(message.kind) && parseReport(message.body);
      if (!report || !selected.includes(report.type)) return false;
    }
    if (goals.size && !message.goal_ids?.some(id => goals.has(id))) return false;
    if (!agents.size || agents.has(message.source)) return true;
    if (message.kind === "user" && state.goals?.some(goal => message.goal_ids?.includes(goal.id) &&
      goal.agents.some(agent => agents.has(agent)))) return true;
    return !["speech", "team_broadcast"].includes(message.kind) && message.targets.some(target => agents.has(target));
  }).sort((first, second) => first.created_at - second.created_at).reverse();
  return {messages, invalid, total: events.length};
}
