export type MessageReply = {
  id: string;
  source: string;
  agent?: string;
  content: string;
  restricted: boolean;
};

export function replyText(reply: MessageReply, draft: string) {
  const mention = reply.agent ? `@${reply.agent} ` : "";
  const quote = reply.content.replace(/(^|[\s,，;；])@/g, "$1＠").replaceAll("\n", "\n> ");
  return `${mention}[ref: ${reply.id} · ${reply.source}]\n> ${quote}\n\n${draft.trim()}`;
}
