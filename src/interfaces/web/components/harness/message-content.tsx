export const labels = {
  chat: "聊天", private: "私信用户",
  request: "请求", feedback: "反馈", proposal: "建议", decision: "决定", update: "进展", question: "问题",
};

type Report = {type: keyof typeof labels; subject?: string; text: string; references?: string[]; evidence?: string[]};

export function parseReport(body: string): Report | null {
  if (!body?.trimStart().startsWith("{")) return null;
  try {
    const value = JSON.parse(body);
    if (typeof value.type !== "string" || !Object.hasOwn(labels, value.type) || typeof value.text !== "string" || !value.text.trim() ||
      (value.subject !== undefined && typeof value.subject !== "string") ||
      Object.keys(value).some(key => !["type", "subject", "text", "references", "evidence"].includes(key))) return null;
    for (const list of [value.references, value.evidence]) {
      if (list !== undefined && (!Array.isArray(list) || !list.every(item => typeof item === "string"))) return null;
    }
    return value;
  } catch { return null; }
}

export function MessageContent({body, className, stoppedBy, compact}: {body: string; className?: string; stoppedBy?: string | null; compact?: boolean}) {
  const report = parseReport(body);
  if (!report) return <p className={className}>{body}</p>;
  const subject = stoppedBy ? `${stoppedBy}暂停当前工作` : report.subject?.trim() ||
    (report.type === "chat" ? "聊天消息" : report.type === "update" ? "工作进展" : undefined);
  const content = <>
    <p className="whitespace-pre-wrap">{report.text}</p>
    {(["evidence", "references"] as const).map(field => report[field]?.length ? (
      <div key={field} className="border-l-2 border-border pl-3 text-xs leading-5 text-muted-foreground">
        <span className="font-medium">{field === "evidence" ? "证据" : "引用"}</span>
        <ul>{report[field].map((item, index) => <li key={index} className="whitespace-pre-wrap">{item}</li>)}</ul>
      </div>
    ) : null)}
  </>;
  return <div className={compact && report.type === 'update' ? 'space-y-1 text-xs leading-[18px] wrap-anywhere' : 'space-y-1 text-[13px] leading-5 wrap-anywhere'}>
    <div className="flex flex-wrap items-center gap-2">
      {subject && <span className="agent-identity rounded border border-current/25 px-1.5 text-[10px] leading-4">{labels[report.type]}</span>}
      <strong className="font-semibold">{subject || labels[report.type]}</strong>
    </div>
    {compact && report.type === 'update' ? <details className="group/report">
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <span className="line-clamp-2 whitespace-pre-wrap group-open/report:hidden">{report.text}</span>
        <span className="text-primary hover:underline group-open/report:hidden">▸ 消息详情</span>
        <span className="hidden text-primary group-open/report:inline">▾ 收起详情</span>
      </summary>
      <div className="mt-1 space-y-1 rounded-md border border-border bg-background/50 p-2">{content}</div>
    </details> : content}
  </div>;
}
