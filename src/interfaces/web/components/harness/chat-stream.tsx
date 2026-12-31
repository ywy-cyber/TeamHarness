"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { Activity, ArrowLeftRight, ChevronRight, ChevronDown, Hash, Reply } from "lucide-react";
import type { MessageReply } from "@/lib/message-reply";
import { MessageCheckboxes } from "./message-checkboxes";

import { clock, streamLabel, streamSummary, type HarnessState, type StreamEntry, type TranscriptEntry } from "@/lib/harness-api";
import { cn } from "@/lib/utils";
import { AgentColorsContext, agentTheme } from "@/lib/agent-theme";
import { DetailMarkdown, MessageContent } from "./message-content";
import { messageCategories, messageCategory, parseReport, type MessageCategory } from "./message-filter";

const CONVERSATION_KINDS = ["user", "speech", "private_user", "chat", "team_broadcast"];
const DIRECT_PREVIEW_LIMIT = 100;

export function AgentActivity({state, connected, onSelectAgent}: {
  state: HarnessState; connected: boolean; onSelectAgent: (agent: string) => void;
}) {
  const colors = useContext(AgentColorsContext);
  const running = new Set(state.running);
  const queued = new Set(state.queued.map(([agent]) => agent));
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && panel.current?.open) {
        panel.current.open = false;
        panel.current.querySelector('summary')?.focus();
      }
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, []);
  return <details ref={panel} className="group relative z-20">
    <summary className={cn('flex cursor-pointer list-none items-center gap-2 rounded-lg border px-3 py-2 text-sm font-semibold shadow-sm select-none transition-colors [&::-webkit-details-marker]:hidden',
      connected && running.size ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-800 hover:bg-emerald-500/25 dark:text-emerald-300' : 'border-border bg-muted hover:bg-muted/70')}>
      <Activity className="size-4" />
      <span aria-live="polite" className="tabular-nums">{!connected ? '状态更新中断' : state.run_status === 'offline' ? '会话宿主离线' : `${running.size}/${state.agents.length} 个 Agent 运行中`}</span>
      <ChevronDown className="size-3.5 text-muted-foreground transition-transform group-open:rotate-180" />
    </summary>
    <ul aria-label="成员运行状态" className="absolute top-full right-0 mt-2 max-h-[min(50dvh,22rem)] w-64 max-w-[calc(100vw-2rem)] divide-y divide-border overflow-y-auto rounded-xl border border-border bg-popover px-3 py-1 text-xs text-popover-foreground shadow-xl">
      {state.agents.map(({agent, active_tool, blocked, state: status}) => {
        const busy = running.has(agent);
        const label = !connected ? '状态未知' : state.run_status === 'offline' ? '离线' : busy ? (active_tool ? `调用工具 · ${active_tool}` : '思考中')
          : blocked ? '已暂停' : queued.has(agent) ? '排队中' : status === 'waiting' ? '等待中' : status === 'error' ? '出错' : '空闲';
        return <li key={agent} {...agentTheme(agent, colors)} className="my-1 flex items-center justify-between gap-3 rounded-md px-3 py-2">
          <button type="button" className="agent-identity -my-2 min-w-0 cursor-pointer truncate rounded py-2 font-medium underline-offset-4 hover:underline focus-visible:underline"
            title={`查看 ${agent} 视角的聊天记录`} aria-label={`查看 ${agent} 视角的聊天记录`}
            onClick={() => {
              if (panel.current) {
                panel.current.open = false;
                panel.current.querySelector('summary')?.focus();
              }
              onSelectAgent(agent);
            }}>{agent}</button>
          <span className={cn('max-w-40 truncate', busy && connected ? 'text-foreground' : 'text-muted-foreground')} title={label}>{label}</span>
        </li>;
      })}
    </ul>
  </details>;
}

/** 按 Unicode 字符截断（中文一字算一个），超长补省略号。 */
function clipText(text: string) {
  const chars = Array.from(text);
  return chars.length > DIRECT_PREVIEW_LIMIT
    ? `${chars.slice(0, DIRECT_PREVIEW_LIMIT).join("")}…`
    : text;
}

/** 点对点摘要：`源 → 目标：正文前 100 字…`；正文缺失时回退原 summary。 */
function directExchangeBody(entry: StreamEntry) {
  const message = entry.payload?.message;
  // 后端会把正文放在 payload.body（direct_exchange 的读投影），也兼容 payload.message.body
  const body = (message?.body ?? entry.payload?.body)?.trim();
  if (!body) return streamSummary(entry);
  const targets = message?.targets?.length ? message.targets : entry.payload?.targets;
  const report = parseReport(body);
  const text = clipText(report?.subject || report?.text || body);
  return targets?.length
    ? `${entry.source ?? "Agent"} → ${targets.join("、")}：${text}`
    : `${entry.source ?? "Agent"}：${text}`;
}

function entryBody(entry: StreamEntry, conversation: boolean) {
  if (entry.kind === "system" && entry.payload?.help) return entry.payload.help;
  if (entry.kind === "direct_exchange") return directExchangeBody(entry);
  return (conversation ? entry.payload?.message?.body : undefined) ?? streamSummary(entry);
}

/** 用户群聊消息显示实际接收成员；缺失时返回空，不猜。 */
function recipients(entry: StreamEntry) {
  if (entry.kind !== "user") return "";
  const targets = entry.payload?.message?.targets ?? entry.payload?.targets;
  return Array.isArray(targets) && targets.length ? `发送给 ${targets.join("、")}` : "";
}

type ReplyAction = {onReply: (reply: MessageReply) => void};

export function ConversationRow({ entry, onReply }: { entry: TranscriptEntry } & ReplyAction) {
  const direct = entry.kind === "direct" || entry.kind === "reply";
  return <MessageRow onReply={onReply} entry={{seq: entry.seq ?? 0, kind: direct ? "direct_exchange" : entry.kind,
    source: entry.from ?? (entry.kind === "user" ? "user" : undefined), at: entry.at ?? 0, summary: entry.text,
    payload: {message: {id: entry.id, external_id: entry.external_id, targets: entry.to, body: entry.text, points: entry.points, reply_to: entry.reply_to}}}} />;
}

function MessageRow({ entry, onOpen, onReply }: { entry: StreamEntry; onOpen?: () => void } & ReplyAction) {
  const colors = useContext(AgentColorsContext);
  const user = entry.kind === "user";
  const direct = entry.kind === "direct_exchange";
  const conversation = CONVERSATION_KINDS.includes(entry.kind);
  const Marker = direct ? ArrowLeftRight : conversation ? ChevronRight : Hash;

  const body = entryBody(entry, conversation);
  const message = entry.payload?.message;
  const report = conversation && !user ? parseReport(body) : null;
  const progress = report?.type === 'update';
  const theme = !user && entry.kind !== "system" ? agentTheme(entry.source, colors) : undefined;
  const id = message?.id ?? entry.payload?.message_id ?? entry.ref_id ?? `#${entry.seq}`;
  function reply() {
    const raw = message?.body ?? entry.payload?.body ?? body;
    const parsed = user ? null : parseReport(raw);
    const content = parsed ? [parsed.subject, parsed.text, ...parsed.evidence ?? [], ...parsed.references ?? []]
      .filter(Boolean).join("\n") : raw;
    onReply({id, source: user ? "用户" : entry.source ?? "系统",
      agent: !user && (conversation || direct) ? entry.source : undefined,
      content: [content, ...message?.points?.map(point => `${point.id} ${point.text}`) ?? []].join("\n"),
      restricted: direct || entry.kind === "private_user" || parsed?.type === "private"});
  }
  return (
    <article {...theme} className={cn("grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2 border-b border-border py-2",
      user && "my-1 rounded-md border border-black/20 bg-black/5 px-2.5 dark:border-white/40 dark:bg-black/25",
      theme && "my-1 rounded-sm px-2.5", theme && (direct ? 'ms-7 sm:ms-10' : progress ? 'ms-4' : 'ms-0'))}>
      <Marker aria-hidden="true" className={cn("agent-identity mt-0.5 size-3.5 text-muted-foreground", user && "text-primary")} />
      <div className="min-w-0">
        <header className="mb-1 flex flex-wrap items-baseline gap-x-3 text-[11px] text-muted-foreground">
          <span className={cn("agent-identity font-semibold wrap-anywhere", user ? "text-primary" : conversation && "text-foreground")}>
            {onOpen ? <>
              <button type="button" className="cursor-pointer underline decoration-dotted underline-offset-4 hover:decoration-solid focus-visible:outline"
                title={`查看 ${entry.source} 发送此消息时的上下文`} onClick={onOpen}>{entry.source}</button>
              {direct ? " · 点对点" : streamLabel(entry).slice(entry.source?.length)}
            </> : direct ? `${entry.source ?? "Agent"} · 点对点` : streamLabel(entry)}
          </span>
          {recipients(entry) && <span className="text-muted-foreground/80">{recipients(entry)}</span>}
          <span className="tabular-nums">{clock(entry.at)}</span>
          <button type="button" className="ml-auto inline-flex cursor-pointer items-center gap-1 rounded px-1 hover:bg-muted hover:text-primary"
            title={`回复 ${id}`} onClick={reply}><Reply className="size-3" />回复</button>
        </header>
        {conversation && !user ? <MessageContent body={body} compact stoppedBy={message?.external_id?.startsWith('stop:') ? entry.source : undefined} className="whitespace-pre-wrap wrap-anywhere text-[13px] leading-5 text-foreground" /> : <p className={cn(
          "whitespace-pre-wrap wrap-anywhere leading-relaxed",
          conversation ? "text-[13px] leading-5 text-foreground" : "text-xs text-muted-foreground",
        )}>
          {body}
        </p>}
        {direct && <details className="mt-1.5 text-xs">
          <summary className="w-fit cursor-pointer text-primary">消息详情</summary>
          <div className="mt-2 space-y-2 rounded-md border border-border bg-background/50 p-3 leading-relaxed wrap-anywhere">
            <p className="text-muted-foreground">{message?.id ?? entry.payload?.message_id ?? entry.ref_id} · {entry.source} → {(message?.targets ?? entry.payload?.targets)?.join("、")}
              {message?.reply_to && ` · 回复 ${message.reply_to}`}</p>
            <MessageContent body={message?.body ?? entry.payload?.body ?? entry.summary} detail />
            {message?.points?.map(point => <div key={point.id}><strong>{point.id}</strong><DetailMarkdown text={point.text} /></div>)}
          </div>
        </details>}
      </div>
    </article>
  );
}

export function ChatStream({ state, onOpenMessage, onReply }: {
  state: HarnessState;
  onOpenMessage: (agent: string, messageId: string) => void;
} & ReplyAction) {
  const viewport = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [selected, setSelected] = useState<readonly MessageCategory[]>(messageCategories);
  const allSelected = selected.length === messageCategories.length;
  const recent = state.stream.slice(-200);
  const entries = allSelected ? recent : recent.filter(entry => {
    const category = messageCategory(entry);
    return category !== null && selected.includes(category);
  });
  const messages = new Map(state.messages?.map(message => [message.id, message]));
  const last = entries.at(-1);
  const lastSeq = last?.seq ?? 0;

  useEffect(() => {
    const element = viewport.current;
    if (!element || (!stick.current && last?.kind !== "user")) return;
    element.scrollTop = element.scrollHeight;
  }, [lastSeq, last?.kind, selected]);

  return <>
    <div className="terminal-gutter border-b border-border bg-muted/20 py-2">
      <MessageCheckboxes label="主对话消息筛选" categories={messageCategories} selected={selected}
        count={entries.length} total={recent.length} onChange={next => { stick.current = true; setSelected(next); }} />
    </div>
    <div
      ref={viewport}
      onScroll={(event) => {
        const element = event.currentTarget;
        stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
      }}
      data-chat-viewport
      className="min-h-0 flex-1 overflow-y-auto"
    >
      <div className="terminal-gutter py-1">
        {!recent.length ? <div className="flex items-start gap-2.5 py-5 text-sm text-muted-foreground">
          <ChevronRight aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
          <p>输入需求开始对话。键入 <code className="text-primary">/help</code> 查看命令。</p>
        </div> : !entries.length && <p role="status" className="py-6 text-center text-sm text-muted-foreground">
          {selected.length ? `最近 ${recent.length} 条记录中没有符合筛选条件的消息` : "请勾选要显示的消息类型"}
        </p>}
        {entries.map(entry => {
          const agent = entry.source;
          const id = entry.payload?.message_id ?? entry.payload?.message?.id ?? entry.ref_id;
          const open = agent && id && state.participants?.includes(agent) &&
            ["speech", "private_user", "chat", "team_broadcast", "direct_exchange"].includes(entry.kind)
            ? () => onOpenMessage(agent, id) : undefined;
          const message = entry.kind === "direct_exchange" && id ? messages.get(id) : undefined;
          return <MessageRow key={entry.seq} entry={message ? {...entry, payload: {...entry.payload, message}} : entry} onOpen={open} onReply={onReply} />;
        })}
      </div>
    </div>
  </>;
}
