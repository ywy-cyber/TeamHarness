export function workspacePromptMessage(workspace, {timestamp = Date.now()} = {}) {
  if (!workspace || typeof workspace.filename !== 'string' || typeof workspace.text !== 'string') return null;
  return {
    role: 'user',
    content: [{type: 'text', text: [`[Workspace prompt: ${workspace.filename}]`, workspace.text, workspace.fixed].filter(Boolean).join('\n')}],
    timestamp,
  };
}

export function workspaceTimeline(changes = []) {
  let current;
  let changed;
  return {
    project(workspace, prefixes) {
      current = workspace;
      changed = JSON.stringify(changes.at(-1)?.workspace) !== JSON.stringify(current);
      const timestamp = Date.now();
      return {
        render(messages, compacted = false, offset = 0) {
          const first = compacted || !changes.length ? current : changes[0].workspace;
          const output = [workspacePromptMessage(first, {timestamp}), ...prefixes].filter(Boolean);
          if (compacted) return [...output, ...messages];
          let start = 0;
          for (const change of changes.slice(1)) {
            const end = change.index - offset;
            output.push(...messages.slice(start, end), workspacePromptMessage(change.workspace, {timestamp}));
            start = end;
          }
          output.push(...messages.slice(start));
          if (changed && changes.length) output.push(workspacePromptMessage(current, {timestamp}));
          return output;
        },
      };
    },
    accept(index, compacted) {
      if (compacted) changes = [];
      if (!changed && changes.length) return {};
      changes.push({index, workspace: current});
      return {workspaceChange: current};
    },
  };
}

export function personalPromptMessage(role, {timestamp = Date.now()} = {}) {
  const prompt = role?.personal_prompt ?? role?.prompt;
  if (!role || typeof role.id !== 'string' || typeof prompt !== 'string' || prompt.length === 0) return null;
  return {
    role: 'user',
    content: [{type: 'text', text: `[Personal prompt: Agent ${role.id}@${role.version}]\n${prompt}`}],
    timestamp,
  };
}

export function composePromptPrefixes({workspace, role, timestamp = Date.now()}) {
  return [
    workspacePromptMessage(workspace, {timestamp}),
    personalPromptMessage(role, {timestamp}),
  ].filter(Boolean);
}
