"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bot, Brain, RefreshCw, Wrench } from "lucide-react";

import { Button } from "@/components/ui/button";
import { AgentColorsContext, agentTheme } from "@/lib/agent-theme";
import { ConversationRow } from "./chat-stream";
import type { MessageReply } from "@/lib/message-reply";
import { MessageCheckboxes } from "./message-checkboxes";
import { agentMessages, agentProcesses, agentMessageCategory, processCategory } from "./message-filter";
import { conversationApi, isAgentTranscript, type AgentTranscript, type AgentTranscriptPage, type TranscriptEntry } from "@/lib/harness-api";
import { applyTranscriptDelta } from "@/lib/transcript-delta";
import { locateMessage, mergeTranscript, processKey, transcriptTimeline, type MessageTarget } from "@/lib/transcript-location";

function ProcessRow({ entry }: { entry: TranscriptEntry }) {
  if (entry.kind === "provider_error") {
    return (
      <article className="border-b border-border py-2.5 text-xs text-rose-300">
        <header className="mb-1 font-medium">供应商请求错误</header>
        <pre className="max-h-52 overflow-auto whitespace-pre-wrap wrap-anywhere">{entry.text}</pre>
      </article>
    );
  }
  if (entry.kind === "thinking") {
    return (
      <article className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-b border-border py-2.5">
        <Brain aria-hidden="true" className="mt-0.5 size-3.5 text-violet-300/70" />
        <div className="min-w-0">
          <header className="mb-0.5 text-[10.5px] text-muted-foreground">思考（模型返回）</header>
          <p className="whitespace-pre-wrap wrap-anywhere font-mono text-[10.5px] leading-relaxed text-muted-foreground/80">
            {entry.text}
          </p>
        </div>
      </article>
    );
  }
  if (entry.kind === "tool" || entry.kind === "tool_result") {
    const label = entry.kind === "tool" ? "调用工具"
      : entry.status === "queued" ? "异步工具已排队"
      : entry.status === "error" ? "工具失败"
      : entry.status === "skipped" ? "工具跳过" : "工具完成";
    return (
      <article className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-b border-border py-2.5">
        <Wrench aria-hidden="true" className="mt-0.5 size-3.5 text-sky-300/70" />
        <div className="min-w-0">
          <header className="mb-0.5 flex flex-wrap items-baseline gap-x-2 text-[10.5px] text-muted-foreground">
            <span>{label} {entry.name}</span>
            {entry.call_ref !== undefined && <span className="tabular-nums">调用 #{entry.call_ref}</span>}
            {entry.job_id && <span className="tabular-nums">作业 #{entry.job_id}</span>}
          </header>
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
        <header className="mb-0.5 text-[10.5px] text-muted-foreground">AI 回复原文</header>
        <p className="whitespace-pre-wrap wrap-anywhere text-xs text-muted-foreground">{entry.text}</p>
      </div>
    </article>
  );
}

/** 左侧主区域：以 Agent 视角查看它看到的聊天记录与最近一轮过程。 */
export function ContextViewer({sessionId, agent, target, onBack, onReply}: {
  onReply: (reply: MessageReply) => void;
  sessionId: string;
  agent: string;
  target?: MessageTarget;
  onBack: () => void;
}) {
  const colors = useContext(AgentColorsContext);
  const [transcript, setTranscript] = useState<AgentTranscript | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [historyError, setHistoryError] = useState("");
  const [historyBusy, setHistoryBusy] = useState(false);
  const historyRequest = useRef<AbortController | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(!target);
  const [locating, setLocating] = useState(Boolean(target));
  const located = useRef(false);
  const [highlight, setHighlight] = useState("");
  const [messages, setMessages] = useState<readonly typeof agentMessages[number][]>(agentMessages);
  const [processes, setProcesses] = useState<readonly typeof agentProcesses[number][]>(agentProcesses);
  const anchor = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const api = conversationApi(sessionId);
    const stream = api.transcriptStream(agent);
    let locatingStarted = false;
    const receive = (result: AgentTranscript) => {
      const retain = !follow.current;
      setTranscript(current => retain && current ? {...result, ...mergeTranscript(
        {...current, runs: current.runs ?? [], older_cursor: current.older_cursor ?? null},
        {...result, runs: result.runs ?? [], older_cursor: result.older_cursor ?? null})} : result);
      if (!target || locatingStarted || located.current) return;
      locatingStarted = true;
      const page = {agent, runs: result.runs ?? [], conversation: result.conversation, older_cursor: result.older_cursor ?? null};
      void locateMessage(target, page, async cursor => {
        const older = await api.transcriptHistory(agent, cursor, controller.signal);
        if (!controller.signal.aborted) prepend(older);
        return older;
      })
        .then(found => {
          if (controller.signal.aborted) return;
          if (found) {
            const run = found.page.runs.find(item => item.dispatch === found.dispatch)!;
            setHighlight(processKey(found.dispatch, run.entries[found.index], found.index));
          } else if (target.seq && result.conversation.some(entry => entry.seq === target.seq && entry.from === agent)) {
            setHighlight(`message:${target.seq}`);
          } else {
            setHistoryError("未找到对应的消息记录，可能已超出保留范围。");
          }
        }).catch(reason => {
          if (!controller.signal.aborted) setHistoryError(String(reason));
        }).finally(() => {
          if (!controller.signal.aborted) {
            located.current = true;
            setLocating(false);
          }
        });
    };
    let previous: string | null = null;
    const showSnapshot = (raw: string) => {
      const result: unknown = JSON.parse(raw);
      if (!isAgentTranscript(result)) throw new Error("聊天流响应无效");
      previous = raw;
      receive(result);
      setError("");
    };
    const fallback = () => {
      stream.close();
      void api.transcript(agent, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        receive(result);
        setError("实时聊天流不可用，当前显示快照。");
      }).catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
      });
    };
    stream.onopen = () => { previous = null; };
    stream.onmessage = event => {
      try { showSnapshot(event.data); }
      catch { fallback(); }
    };
    stream.addEventListener("patch", event => {
      try { showSnapshot(applyTranscriptDelta(previous, event.data)); }
      catch { fallback(); }
    });
    stream.onerror = () => {
      if (stream.readyState === EventSource.CLOSED) fallback();
    };
    return () => { controller.abort(); stream.close(); };
  }, [sessionId, agent, retry, target]);

  useEffect(() => () => historyRequest.current?.abort(), []);

  useEffect(() => {
    const element = viewport.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [transcript, messages, processes]);

  useEffect(() => {
    if (highlight && anchor.current) {
      anchor.current.scrollIntoView({block: "center"});
      anchor.current.focus({preventScroll: true});
    }
  }, [highlight]);

  const marker = (key: string) => highlight === key ? {
    ref: anchor, tabIndex: -1, className: "rounded-sm bg-primary/10 ring-1 ring-inset ring-primary/60",
  } : undefined;

  function prepend(page: AgentTranscriptPage) {
    setTranscript(current => current && {...current, ...mergeTranscript(
      {...current, runs: current.runs ?? [], older_cursor: current.older_cursor ?? null}, page, true)});
  }
  const olderCursor = transcript?.older_cursor;
  const loadOlder = async () => {
    if (!olderCursor || historyRequest.current) return;
    const request = new AbortController();
    historyRequest.current = request;
    setHistoryBusy(true);
    setHistoryError("");
    try {
      const page = await conversationApi(sessionId).transcriptHistory(agent, olderCursor, request.signal);
      if (!request.signal.aborted) {
        follow.current = false;
        prepend(page);
        if (viewport.current) viewport.current.scrollTop = 0;
      }
    } catch (reason) {
      if (!request.signal.aborted) setHistoryError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (historyRequest.current === request) {
        historyRequest.current = null;
        if (!request.signal.aborted) setHistoryBusy(false);
      }
    }
  };
  const runs = transcript?.runs?.length ? transcript.runs : transcript?.last_run.length ?
    [{dispatch: 0, entries: transcript.last_run}] : [];
  const timeline = transcriptTimeline(runs, transcript?.conversation ?? []);
  const visible = timeline.filter(({entry, dispatch}) => dispatch === undefined
    ? messages.includes(agentMessageCategory(entry, agent)) : processes.includes(processCategory(entry)));
  const headers = new Set<number>();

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
          {locating && <span role="status" className="text-xs">正在定位消息…</span>}
          {olderCursor && !locating && (
            <Button type="button" size="sm" variant="outline" disabled={historyBusy} onClick={() => void loadOlder()}>
              {historyBusy ? "读取中…" : "查看较早运行记录"}
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" className="gap-1.5" onClick={onBack}>
            <ArrowLeft className="size-3.5" aria-hidden="true" /> 返回主对话
          </Button>
        </div>
      </div>

      <div className="terminal-gutter max-h-[28dvh] shrink-0 space-y-1 overflow-y-auto border-b border-border bg-muted/20 py-2">
        <MessageCheckboxes label="消息" categories={agentMessages} selected={messages} onChange={setMessages} />
        <MessageCheckboxes label="执行过程" categories={agentProcesses} selected={processes} onChange={setProcesses} />
      </div>
      {error && (
        <div role="alert" className="flex shrink-0 items-center gap-2 py-2 text-xs text-rose-300">
          <span>{error}</span>
          <Button type="button" size="sm" variant="ghost" className="gap-1.5"
            onClick={() => { setError(""); setRetry(attempt => attempt + 1); }}>
            <RefreshCw className="size-3.5" aria-hidden="true" /> 重试
          </Button>
        </div>
      )}
      {historyError && <p role="alert" className="shrink-0 py-2 text-xs text-rose-300">{historyError}</p>}
      {!transcript && !error && <p role="status" className="py-3 text-xs text-muted-foreground">正在读取聊天记录…</p>}

      {transcript && (
        <div ref={viewport} className="min-h-0 flex-1 overflow-y-auto" onScroll={({currentTarget}) => {
          if (!locating) follow.current = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 64;
        }}>
          <div className="terminal-gutter py-1">
            {!visible.length && (
              <p role="status" className="py-3 text-xs text-muted-foreground">{timeline.length
                ? "已加载的记录中没有符合筛选条件的消息。" : "这个 Agent 还没有看到任何消息。"}</p>
            )}
            {visible.map(({key, entry, dispatch}) => {
              const first = dispatch !== undefined && !headers.has(dispatch);
              if (dispatch !== undefined) headers.add(dispatch);
              return (
              <div key={key} {...marker(key)}>
                {first && <h3 className="mt-2 border-t-2 border-border py-2 text-[11px] font-semibold text-muted-foreground">
                  {dispatch ? `运行 #${dispatch}` : "最近一轮运行"}
                </h3>}
                {dispatch === undefined ? <ConversationRow entry={entry} onReply={onReply} /> : <ProcessRow entry={entry} />}
              </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
