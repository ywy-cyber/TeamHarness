"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bot, Brain, RefreshCw, Wrench } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { AgentColorsContext, agentTheme } from "@/lib/agent-theme";
import { messageCommand } from "@/lib/message-command";
import { CommandText } from "./command-text";
import { conversationApi, type AgentTranscript, type TranscriptEntry } from "@/lib/harness-api";

const AGENT_KINDS = new Set(["speech", "chat", "team_broadcast", "direct", "reply"]);

function kindLabel(entry: TranscriptEntry, agent: string) {
  if (entry.kind === "user") return "用户";
  if (entry.kind === "speech") return `${entry.from ?? agent} 回复用户`;
  if (entry.kind === "team_broadcast") return `${entry.from ?? agent} 广播给队友`;
  if (entry.kind === "chat") return "群聊";
  if (entry.kind === "direct") return `${entry.from ?? agent} 的点对点`;
  if (entry.kind === "system") return "系统";
  return entry.from ? `${entry.from} → ${agent}` : entry.kind;
}

function ConversationRow({ entry, agent }: { entry: TranscriptEntry; agent: string }) {
  const colors = useContext(AgentColorsContext);
  const fromUser = entry.kind === "user";
  const fromAgent = AGENT_KINDS.has(entry.kind);
  const theme = fromAgent ? agentTheme(entry.from, colors) : undefined;
  const command = messageCommand(entry.kind, entry.text);
  return (
    <article {...theme} data-message-command={command?.tone} className={cn("grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-b border-border py-3",
      (fromUser || fromAgent) && "py-4", theme && "my-1 rounded-sm px-2.5")}>
      <span aria-hidden="true"
        className={cn("agent-dot mt-1 size-2 rounded-full bg-muted-foreground/40", fromUser && "bg-primary")} />
      <div className="min-w-0">
        <header className="mb-1 flex flex-wrap items-baseline gap-x-3 text-[11px] text-muted-foreground">
          <span className={cn("agent-identity font-semibold wrap-anywhere", fromUser && "text-primary", fromAgent && "text-foreground")}>
            {kindLabel(entry, agent)}
          </span>
          {command && <span className="command-badge">{command.label}</span>}
          {entry.seq ? <span className="tabular-nums">#{entry.seq}</span> : null}
        </header>
        <p className={cn("whitespace-pre-wrap wrap-anywhere leading-relaxed",
          fromUser || fromAgent ? "text-sm text-foreground" : "text-xs text-muted-foreground")}>
          <CommandText text={entry.text} command={command} />
        </p>
      </div>
    </article>
  );
}

function ProcessRow({ entry }: { entry: TranscriptEntry }) {
  if (entry.kind === "thinking") {
    return (
      <article className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-b border-border py-2.5">
        <Brain aria-hidden="true" className="mt-0.5 size-3.5 text-violet-300/70" />
        <div className="min-w-0">
          <header className="mb-0.5 text-[10.5px] text-muted-foreground">思考过程（模型内部，不发给用户）</header>
          <p className="whitespace-pre-wrap wrap-anywhere font-mono text-[10.5px] leading-relaxed text-muted-foreground/80">
            {entry.text}
          </p>
        </div>
      </article>
    );
  }
  if (entry.kind === "tool") {
    return (
      <article className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-b border-border py-2.5">
        <Wrench aria-hidden="true" className="mt-0.5 size-3.5 text-sky-300/70" />
        <div className="min-w-0">
          <header className="mb-0.5 text-[10.5px] text-muted-foreground">调用工具 {entry.name}</header>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[10.5px] text-muted-foreground/80">
            {entry.text}
          </pre>
        </div>
      </article>
    );
  }
  return (
    <article className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-b border-border py-2.5">
      <span aria-hidden="true" className="mt-1 size-2 rounded-full bg-muted-foreground/40" />
      <div className="min-w-0">
        <header className="mb-0.5 text-[10.5px] text-muted-foreground">模型正文（未显示给用户）</header>
        <p className="whitespace-pre-wrap wrap-anywhere text-xs text-muted-foreground">{entry.text}</p>
      </div>
    </article>
  );
}

/** 左侧主区域：以 Agent 视角查看它看到的聊天记录与最近一轮过程。 */
export function ContextViewer({sessionId, agent, onBack}: {
  sessionId: string;
  agent: string;
  onBack: () => void;
}) {
  const colors = useContext(AgentColorsContext);
  const [transcript, setTranscript] = useState<AgentTranscript | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    // 放入微任务，避免在 effect 体内同步 setState（react-hooks/set-state-in-effect）。
    const start = setTimeout(() => { if (!controller.signal.aborted) setLoading(true); }, 0);
    conversationApi(sessionId).transcript(agent, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return;
        setTranscript(result);
        setError("");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setTranscript(null);
        setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => { clearTimeout(start); if (!controller.signal.aborted) setLoading(false); });
    return () => { clearTimeout(start); controller.abort(); };
  }, [sessionId, agent, retry]);

  useEffect(() => {
    const element = viewport.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [transcript]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div {...agentTheme(agent, colors)} className="flex shrink-0 flex-wrap items-center gap-2 rounded-sm border-b border-border px-2.5 py-2">
        <span className="agent-identity inline-flex items-center gap-1.5 text-[12.5px] font-semibold">
          <Bot className="size-3.5" aria-hidden="true" /> {agent} 视角的聊天记录
        </span>
        {transcript && (
          <span className="text-[10.5px] text-muted-foreground">
            游标 chat {transcript.cursors.chat} · inbox {transcript.cursors.inbox} · bcast {transcript.cursors.broadcast}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <Button type="button" size="sm" variant="ghost" className="gap-1.5" disabled={loading}
            onClick={() => setRetry(attempt => attempt + 1)}>
            <RefreshCw className={loading ? "size-3.5 animate-spin" : "size-3.5"} aria-hidden="true" /> 刷新
          </Button>
          <Button type="button" size="sm" variant="outline" className="gap-1.5" onClick={onBack}>
            <ArrowLeft className="size-3.5" aria-hidden="true" /> 返回主对话
          </Button>
        </div>
      </div>

      {error && <p role="alert" className="shrink-0 py-2 text-xs text-rose-300">{error}</p>}
      {!transcript && !error && <p role="status" className="py-3 text-xs text-muted-foreground">正在读取聊天记录…</p>}

      {transcript && (
        <div ref={viewport} className="min-h-0 flex-1 overflow-y-auto">
          <div className="terminal-gutter py-1">
            {!transcript.conversation.length && (
              <p className="py-3 text-xs text-muted-foreground">这个 Agent 还没有看到任何消息。</p>
            )}
            {transcript.conversation.map((entry, index) => (
              <ConversationRow key={`c-${index}`} entry={entry} agent={agent} />
            ))}
          </div>

          {transcript.last_run.length > 0 && (
            <section aria-label="最近一轮过程" className="terminal-gutter mt-2 border-t-2 border-border pt-2">
              <h3 className="py-2 text-[11px] font-semibold text-muted-foreground">最近一轮的运行过程（模型内部）</h3>
              {transcript.last_run.map((entry, index) => (
                <ProcessRow key={`p-${index}`} entry={entry} />
              ))}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
