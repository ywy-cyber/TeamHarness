import { messageCommand } from "@/lib/message-command";

/** 保留原文及换行，不解析 HTML，不对参数做内容改写。 */
export function CommandText({ text, command }: { text: string; command: ReturnType<typeof messageCommand> }) {
  if (!command) return <>{text}</>;
  const end = command.offset + command.token.length;
  return <>{text.slice(0, command.offset)}<code className="command-token">{command.token}</code>{text.slice(end)}</>;
}
