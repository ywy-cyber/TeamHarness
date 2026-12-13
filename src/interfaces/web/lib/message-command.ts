/** 仅识别用户消息开头的指令；显示分类不是执行成功回执。 */
export function messageCommand(kind: string, text: string) {
  if (kind !== "user") return null;
  const match = /^\s*(\/[A-Za-z][A-Za-z0-9_]*)(?=\s|$)/u.exec(text);
  if (!match) return null;
  return { token: match[1], offset: match.index + match[0].length - match[1].length,
    label: match[1].toLowerCase() === "/stop" ? "停止指令" : "用户指令",
    tone: match[1].toLowerCase() === "/stop" ? "stop" : "command" };
}
