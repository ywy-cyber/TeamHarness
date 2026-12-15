"use client";

import { useContext, useCallback, useEffect, useRef, useState } from "react";
import { AgentColorsContext, agentTheme } from "@/lib/agent-theme";
import { conversationApi, type TraceEvent } from "@/lib/harness-api";
import { Button } from "@/components/ui/button";

const kindLabels: Record<string, string> = {
  run_started: "开始运行",
  run_finished: "运行结束",
  run_failed: "运行失败",
  run_cancelled: "运行已取消",
  model_started: "请求模型",
  model_failed: "模型请求失败",
  tool_started: "开始工具调用",
  tool_finished: "工具调用结束",
  tool_failed: "工具调用失败",
};

export function RunTracePanel({ sessionId }: { sessionId: string }) {
  const colors = useContext(AgentColorsContext);
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [agent, setAgent] = useState("");

  const pending = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError(false);
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const result = await conversationApi(sessionId).trace(controller.signal);
      if (pending.current !== controller) return;
      setEvents(result.events);
    } catch {
      if (pending.current === controller) setError(true);
    } finally {
      clearTimeout(timeout);
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  }, [sessionId]);

  useEffect(() => {
    const start = setTimeout(() => void refresh(), 0);
    return () => {
      clearTimeout(start);
      const request = pending.current;
      pending.current = null;
      request?.abort();
    };
  }, [refresh]);

  const agents = Array.from(new Set(events.map((event) => event.agent_id).filter(Boolean)));
  const visible = agent ? events.filter((event) => event.agent_id === agent) : events;
  const runs = new Map<string, TraceEvent[]>();
  for (const event of visible) {
    const run = runs.get(event.run_id) ?? [];
    run.push(event);
    runs.set(event.run_id, run);
  }

  return (
    <section className="space-y-3 p-3" aria-label="会话运行轨迹">
      <div className="flex items-center justify-between gap-2">
        <select
          aria-label="按 Agent 筛选"
          className="min-w-0 rounded border border-border bg-background p-1.5 text-xs"
          value={agent}
          onChange={(event) => setAgent(event.target.value)}
        >
          <option value="">全部 Agent</option>
          {agents.map((name) => <option key={name}>{name}</option>)}
        </select>
        <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => void refresh()}>
          刷新
        </Button>
      </div>
      {loading && <p className="text-xs text-muted-foreground">正在读取轨迹…</p>}
      {error && <p role="alert" className="text-xs text-destructive">读取运行轨迹失败，请刷新重试。</p>}
      {!loading && !error && !visible.length && <p className="text-xs text-muted-foreground">没有运行记录。</p>}
      {Array.from(runs).reverse().map(([runId, entries]) => (
        <details key={runId} {...agentTheme(entries.at(-1)?.agent_id, colors)} className="rounded border border-border px-2.5 py-2">
          <summary className="cursor-pointer break-all text-xs">
            <span className="agent-identity font-semibold">{entries.at(-1)?.agent_id}</span>{" "}
            <span className="text-muted-foreground">{kindLabels[entries.at(-1)?.kind ?? ""] ?? entries.at(-1)?.kind}</span>
            {entries.at(-1)?.code && <span className="ml-2 text-destructive">{entries.at(-1)?.code}</span>}
          </summary>
          <p className="mt-2 break-all text-[11px] text-muted-foreground">运行 ID {runId}</p>
          <ol className="mt-2 space-y-2 border-l border-border pl-2.5">
            {entries.map((event) => (
              <li key={event.seq} className="space-y-0.5 break-all text-xs">
                <p>
                  {kindLabels[event.kind] ?? event.kind}
                  {event.tool_name && <span className="ml-2 text-muted-foreground">{event.tool_name}</span>}
                  {event.code && <span className="ml-2 text-destructive">{event.code}</span>}
                </p>
                {event.step_id && <p className="text-[11px] text-muted-foreground">
                  步骤 {event.step_id}{event.parent_step_id && ` · 父步骤 ${event.parent_step_id}`}
                </p>}
              </li>
            ))}
          </ol>
        </details>
      ))}
    </section>
  );
}
