import type { Task } from './harness-api';

// Replace only the task token, even when editing an earlier line of a batch.
export function goalTaskCompletion(text: string, caret: number, tasks: Task[]) {
  if (!/^\s*\/goal\s/i.test(text)) return;
  const left = text.slice(0, caret);
  const line = left.slice(left.lastIndexOf('\n') + 1);
  const token = /^\s*\/goal(?:\s+@\S+)+\s+--([\w-]*)$/i.exec(line)?.[1];
  if (token === undefined) return;
  const tail = text.slice(caret).replace(/^[\w-]*/, '');
  const start = caret - token.length;
  return {
    start, tail,
    matches: tasks.filter(task => task.status === 'active' && task.id.toLowerCase().startsWith(token.toLowerCase()) && task.id !== token)
      .map(task => ({ name: task.id, arguments: task.title })),
  };
}
