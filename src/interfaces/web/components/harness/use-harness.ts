"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { conversationApi, type HarnessState, type SearchResult } from "@/lib/harness-api";

const REFRESH_TIMEOUT_MS = 8000;

function signature(state: HarnessState) {
  // 比较完整投影，不能只比较末条 ID：核查、等待与待核对派发可在 ID 不变时更新。
  return JSON.stringify(state);
}

export function useHarness(sessionId: string) {
  const api = useMemo(() => conversationApi(sessionId), [sessionId]);
  const [state, setState] = useState<HarnessState | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const previous = useRef("");
  const inflight = useRef(false);
  const activeRequest = useRef<AbortController | null>(null);
  // 被互斥吞掉的强制刷新，在下一轮补齐，避免「发送后要等 2.5s 才看到消息」。
  const forceNext = useRef(false);

  const refresh = useCallback(async (force = false) => {
    if (inflight.current) {
      if (force) forceNext.current = true;
      return;
    }
    const effectiveForce = force || forceNext.current;
    forceNext.current = false;
    inflight.current = true;
    const controller = new AbortController();
    activeRequest.current = controller;
    const timer = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
    try {
      const next = await api.state(controller.signal);
      if (activeRequest.current !== controller) return;
      setConnected(true);
      setError(null);
      const nextSignature = signature(next);
      if (!effectiveForce && nextSignature === previous.current) return;
      previous.current = nextSignature;
      setState(next);
    } catch (reason) {
      if (activeRequest.current !== controller) return;
      // 超时标记断开；卸载引起的取消由上面的身份检查忽略。
      if (controller.signal.aborted) {
        setConnected(false);
        setError(`状态请求超时（${REFRESH_TIMEOUT_MS / 1000}s），正在重试`);
        return;
      }
      setConnected(false);
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      clearTimeout(timer);
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        inflight.current = false;
      }
    }
  }, [api]);

  useEffect(() => {
    // 放到定时器里触发，避免在 effect 体内同步调用 setState（react-hooks/set-state-in-effect）。
    const initial = setTimeout(() => void refresh(true), 0);
    const timer = setInterval(() => void refresh(), 2500);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
      const request = activeRequest.current;
      activeRequest.current = null;
      inflight.current = false;
      request?.abort();
    };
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

  const setReception = useCallback(
    async (agent: string, blocked: boolean) => {
      await api.reception(agent, blocked);
      await refresh(true);
    },
    [api, refresh],
  );

  const compactAgent = useCallback(async (agent: string) => {
    const result = await api.compact(agent);
    await refresh(true);
    return result;
  }, [api, refresh]);

  const search = useCallback(
    (query: string, include_session: string[]): Promise<SearchResult> =>
      api.view(query, include_session),
    [api],
  );

  return { state, connected, error, refresh, send, stop, setReception, compactAgent, search };
}
