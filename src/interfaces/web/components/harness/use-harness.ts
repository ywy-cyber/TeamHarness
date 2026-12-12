"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { conversationApi, type HarnessState, type SearchResult } from "@/lib/harness-api";

function signature(state: HarnessState) {
  return JSON.stringify([
    state.participants,
    state.can_run,
    state.tasks.map((task) => `${task.id}:${task.status}:${task.revision}`),
    state.events.map((event) => `${event.id}:${event.status}:${event.revision}`),
    state.stream.at(-1)?.seq ?? 0,
    state.messages.at(-1)?.id ?? "",
    state.agents.map((agent) => `${agent.agent}:${agent.state}`),
    state.running,
    state.queued,
  ]);
}

export function useHarness(sessionId: string) {
  const api = useMemo(() => conversationApi(sessionId), [sessionId]);
  const [state, setState] = useState<HarnessState | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const previous = useRef("");
  const inflight = useRef(false);

  const refresh = useCallback(async (force = false) => {
    if (inflight.current) return;
    inflight.current = true;
    try {
      const next = await api.state();
      setConnected(true);
      setError(null);
      const nextSignature = signature(next);
      if (!force && nextSignature === previous.current) return;
      previous.current = nextSignature;
      setState(next);
    } catch (reason) {
      setConnected(false);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      inflight.current = false;
    }
  }, [api]);

  useEffect(() => {
    void refresh(true);
    const timer = setInterval(() => void refresh(), 2500);
    return () => clearInterval(timer);
  }, [refresh]);

  const send = useCallback(
    async (text: string, requestId?: string) => {
      const result = await api.chat(text, requestId);
      void refresh(true);
      return result;
    },
    [api, refresh],
  );

  const stop = useCallback(async () => {
    const result = await api.stop();
    await refresh(true);
    return result;
  }, [api, refresh]);

  const runAgent = useCallback(
    async (agent: string) => {
      await api.run(agent);
      await refresh(true);
    },
    [api, refresh],
  );

  const search = useCallback(
    (query: string, include_session: string[]): Promise<SearchResult> =>
      api.view(query, include_session),
    [api],
  );

  return { state, connected, error, refresh, send, stop, runAgent, search };
}
