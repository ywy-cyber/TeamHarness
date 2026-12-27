import { memo } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { labels, parseReport } from "./message-filter";

export const DetailMarkdown = memo(function DetailMarkdown({text}: {text: string}) {
  return <div className="space-y-2 wrap-anywhere [&_p]:whitespace-pre-line [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-muted [&_pre]:p-2 [&_code]:bg-muted [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_th]:border [&_td]:border [&_th]:p-1 [&_td]:p-1 [&_tr:nth-child(even)]:bg-muted/50 [&_h1]:text-base [&_h2]:text-sm [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold">
    <Markdown remarkPlugins={[remarkGfm]} skipHtml components={{
      a: ({href, children}) => href && /^https?:\/\//i.test(href)
        ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline">{children}</a>
        : <>{children}</>,
      img: ({alt}) => <>{alt}</>,
      table: ({children}) => <div className="overflow-x-auto"><table>{children}</table></div>,
    }}>{text}</Markdown>
  </div>;
});

export function MessageContent({body, className, stoppedBy, compact, detail}: {body: string; className?: string; stoppedBy?: string | null; compact?: boolean; detail?: boolean}) {
  const report = parseReport(body);
  if (!report) return detail ? <DetailMarkdown text={body} /> : <p className={className}>{body}</p>;
  const markdown = detail || (compact && report.type === "update");
  const subject = stoppedBy ? `${stoppedBy}暂停当前工作` : report.subject?.trim() ||
    (report.type === "chat" ? "聊天消息" : report.type === "update" ? "工作进展" : undefined);
  const content = <>
    {markdown ? <DetailMarkdown text={report.text} /> : <p className="whitespace-pre-wrap">{report.text}</p>}
    {(["evidence", "references"] as const).map(field => report[field]?.length ? (
      <div key={field} className="border-l-2 border-border pl-3 text-xs leading-5 text-muted-foreground">
        <span className="font-medium">{field === "evidence" ? "证据" : "引用"}</span>
        <ul>{report[field].map((item, index) => <li key={index}>{markdown ? <DetailMarkdown text={item} /> : <span className="whitespace-pre-wrap">{item}</span>}</li>)}</ul>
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
