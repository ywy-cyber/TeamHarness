import type { HarnessState } from "@/lib/harness-api";
import { labels, parseReport } from "./message-content";

export const channels: Record<string, string> = {
  user: "用户", speech: "用户广播", team_broadcast: "团队广播", direct: "点对点", reply: "回复",
};
export const categories = { ...channels, ...labels };

export function filterEvents(state: HarnessState, selected: string[], input: string) {
  const agents = new Set<string>();
  const goals = new Set<string>();
  const invalid: number[] = [];
  const members = new Set(state.participants);
  for (const message of state.messages) {
    if (message.kind !== "user") members.add(message.source);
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
  const messages = invalid.length ? [] : state.messages.filter(message => {
    if (selected.length && !selected.includes(message.kind)) {
      const report = message.kind !== "user" && parseReport(message.body);
      if (!report || !selected.includes(report.type)) return false;
    }
    if (goals.size && !message.goal_ids?.some(id => goals.has(id))) return false;
    if (!agents.size || agents.has(message.source)) return true;
    if (message.kind === "user" && state.goals?.some(goal => message.goal_ids?.includes(goal.id) &&
      goal.agents.some(agent => agents.has(agent)))) return true;
    return !["speech", "team_broadcast"].includes(message.kind) && message.targets.some(target => agents.has(target));
  }).reverse();
  return {messages, invalid};
}
