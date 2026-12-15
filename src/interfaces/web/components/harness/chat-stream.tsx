"use client";

import { useContext, useEffect, useRef } from "react";
import { ArrowLeftRight, ChevronRight, Hash } from "lucide-react";

import { clock, streamLabel, streamSummary, type HarnessState, type StreamEntry } from "@/lib/harness-api";
import { cn } from "@/lib/utils";
import { AgentColorsContext, agentTheme } from "@/lib/agent-theme";
import { messageCommand } from "@/lib/message-command";
import { CommandText } from "./command-text";

const CONVERSATION_KINDS = ["user", "speech", "chat", "team_broadcast"];
const DIRECT_PREVIEW_LIMIT = 100;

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
  const text = clipText(body);
  return targets?.length
    ? `${entry.source ?? "Agent"} → ${targets.join("、")}：${text}`
    : `${entry.source ?? "Agent"}：${text}`;
}

function entryBody(entry: StreamEntry, conversation: boolean) {
  if (entry.kind === "system" && entry.payload?.help) return entry.payload.help;
  if (entry.kind === "handoff") return "已交还控制权";
  if (entry.kind === "direct_exchange") return directExchangeBody(entry);
  return (conversation ? entry.payload?.message?.body : undefined) ?? streamSummary(entry);
}

/** 用户群聊消息显示实际接收成员；缺失时返回空，不猜。 */
function recipients(entry: StreamEntry) {
  if (entry.kind !== "user") return "";
  const targets = entry.payload?.message?.targets ?? entry.payload?.targets;
  return Array.isArray(targets) && targets.length ? `发送给 ${targets.join("、")}` : "";
}

function MessageRow({ entry }: { entry: StreamEntry }) {
  const colors = useContext(AgentColorsContext);
  const user = entry.kind === "user";
  const direct = entry.kind === "direct_exchange";
  const conversation = CONVERSATION_KINDS.includes(entry.kind);
  const Marker = direct ? ArrowLeftRight : conversation ? ChevronRight : Hash;

  const body = entryBody(entry, conversation);
  const command = messageCommand(entry.kind, body);
  const theme = !user && entry.kind !== "system" ? agentTheme(entry.source, colors) : undefined;
  return (
    <article {...theme} data-message-command={command?.tone} className={cn("grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-b border-border py-3",
      conversation && "py-4", theme && "my-1 rounded-sm px-2.5")}>
      <Marker aria-hidden="true" className={cn("agent-identity mt-0.5 size-3.5 text-muted-foreground", user && "text-primary")} />
      <div className="min-w-0">
        <header className="mb-1 flex flex-wrap items-baseline gap-x-3 text-[11px] text-muted-foreground">
          <span className={cn("agent-identity font-semibold wrap-anywhere", user ? "text-primary" : conversation && "text-foreground")}>
            {streamLabel(entry)}
          </span>
          {command && <span className="command-badge">{command.label}</span>}
          {recipients(entry) && <span className="text-muted-foreground/80">{recipients(entry)}</span>}
          <span className="tabular-nums">{clock(entry.at)}</span>
        </header>
        <p className={cn(
          "whitespace-pre-wrap wrap-anywhere leading-relaxed",
          conversation ? "text-sm text-foreground" : "text-xs text-muted-foreground",
        )}>
          <CommandText text={body} command={command} />
        </p>
      </div>
    </article>
  );
}

export function ChatStream({ state }: { state: HarnessState }) {
  const viewport = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const entries = state.stream.slice(-200);
  const last = entries.at(-1);
  const lastSeq = last?.seq ?? 0;

  useEffect(() => {
    const element = viewport.current;
    if (!element || (!stick.current && last?.kind !== "user")) return;
    element.scrollTop = element.scrollHeight;
  }, [lastSeq, last?.kind]);

  if (!entries.length) {
    return (
      <div className="terminal-gutter flex min-h-0 flex-1 items-start gap-2.5 py-5 text-sm text-muted-foreground">
        <ChevronRight aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
        <p>输入需求开始对话。键入 <code className="text-primary">/help</code> 查看命令。</p>
      </div>
    );
  }

  return (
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
        {entries.map((entry) => <MessageRow key={entry.seq} entry={entry} />)}
      </div>
    </div>
  );
}
