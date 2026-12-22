export function orderedAgents<Member extends {agent: string}>(agents: Member[], order: string[]) {
  const positions = new Map(order.map((name, index) => [name, index]));
  return [...agents].sort((left, right) =>
    (positions.get(left.agent) ?? order.length) - (positions.get(right.agent) ?? order.length));
}

export function moveAgent(names: string[], source: string, target: string) {
  const from = names.indexOf(source);
  const to = names.indexOf(target);
  if (from < 0 || to < 0 || from === to) return names;
  const next = [...names];
  next.splice(from, 1);
  next.splice(to, 0, source);
  return next;
}
