"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Activity, PanelRight, Square, Terminal } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { COMMAND_LABELS, agentLibrary, conversations, mergeAgentIds, type AgentVersion, type Conversation, type ConversationCatalog } from "@/lib/harness-api";
import { ChatStream } from "@/components/harness/chat-stream";
import { AgentSettingsControl } from "@/components/harness/agent-settings";
import { AgentLibraryControl } from "@/components/harness/agent-library";
import { HarnessAdminControl } from "@/components/harness/harness-admin";
import { ContextViewer } from "@/components/harness/context-viewer";
import { SessionPermissionDialog } from "@/components/harness/session-permission";
import { SessionAdminControl } from "@/components/harness/session-admin";
import { Composer } from "@/components/harness/composer";
import { ConversationControls } from "@/components/harness/conversation-controls";
import { useHarness } from "@/components/harness/use-harness";
import { WorkTrace } from "@/components/harness/work-trace";

function ConnectionBadge({ connected, canRun }: { connected: boolean; canRun: boolean }) {
  const text = !connected ? "连接失败" : canRun ? "配置允许运行" : "离线记录模式";
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap text-[10.5px] font-medium",
        !connected
          ? "text-rose-300"
          : canRun
            ? "text-primary"
            : "text-muted-foreground",
      )}
    >
      <span className="size-1.5 shrink-0 rounded-full bg-current" />
      {text}
    </span>
  );
}

function LoadingState() {
  return (
    <div className="terminal-gutter flex min-h-0 flex-1 flex-col gap-3 py-5">
      {[0, 1, 2].map((index) => (
        <div
          key={index}
          className="flex flex-col gap-2 border-b border-border pb-3"
        >
          <Skeleton className="h-2.5 w-16" />
          <Skeleton className="h-3 w-56 max-w-full" />
          <Skeleton className="h-3 w-40 max-w-full" />
        </div>
      ))}
    </div>
  );
}

const defaultSession: Conversation = {id: "default", title: "默认会话", created_at: null};

export function HarnessConsole() {
  const [catalog, setCatalog] = useState<ConversationCatalog | null>(null);
  const [current, setCurrent] = useState(defaultSession);
  const [initialized, setInitialized] = useState(false);
  const [libraryVersions, setLibraryVersions] = useState<AgentVersion[]>([]);

  useEffect(() => {
    let active = true;
    const load = (initial: boolean) => {
      void conversations.list().then((result) => {
        if (!active) return;
        if (initial) {
          const id = new URLSearchParams(location.search).get("session");
          setCurrent(result.sessions.find((session) => session.id === id) ?? defaultSession);
        } else {
          // 定时同步：外部新建/删除会话后下拉要跟上；当前会话被删则退回默认会话。
          setCurrent((previous) => {
            if (result.sessions.some((session) => session.id === previous.id)) return previous;
            const url = new URL(location.href);
            url.searchParams.delete("session");
            history.replaceState(null, "", url);
            return defaultSession;
          });
        }
        setCatalog(result);
      }).catch((reason) => {
        if (active && initial) toast.error(`会话列表加载失败：${reason instanceof Error ? reason.message : String(reason)}`);
      }).finally(() => {
        if (active && initial) setInitialized(true);
      });
    };
    load(true);
    const timer = setInterval(() => load(false), 10000);
    return () => { active = false; clearInterval(timer); };
  }, []);

  // 库内 Agent 用于补全与新建会话候选；成员只能来自 Agent 库，读取失败不影响输入。
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      void agentLibrary.list(controller.signal).then((result) => {
        if (!controller.signal.aborted) setLibraryVersions(result.versions);
      }).catch((reason) => {
        if (!controller.signal.aborted) {
          setLibraryVersions([]);
          toast.error(`Agent 库读取失败：${reason instanceof Error ? reason.message : String(reason)}`);
        }
      });
    };
    load();
    // Agents 管理里新建/修改后，让 @ 补全与新建会话候选立即跟上。
    window.addEventListener("harness:agent-library-changed", load);
    return () => {
      window.removeEventListener("harness:agent-library-changed", load);
      controller.abort();
    };
  }, []);

  function select(session: Conversation) {
    const url = new URL(location.href);
    if (session.id === "default") url.searchParams.delete("session");
    else url.searchParams.set("session", session.id);
    history.replaceState(null, "", url);
    setCurrent(session);
  }

  if (!initialized) return (
    <div className="flex h-dvh flex-col font-mono" aria-label="正在加载会话"><LoadingState /></div>
  );
  return (
    <ConversationWorkspace key={current.id} session={current}
      libraryAgents={mergeAgentIds([], libraryVersions.map((version) => version.id))}
      presets={catalog?.presets.map((preset) => preset.id) ?? []}
      controls={<ConversationControls catalog={catalog} current={current} onSelect={select}
        libraryVersions={libraryVersions}
        onCreated={(session) => {
          setCatalog((previous) => previous ? {
            ...previous, sessions: [previous.sessions[0], session, ...previous.sessions.slice(1)],
          } : previous);
          select(session);
        }} />}
    />
  );
}

function ConversationWorkspace({session, controls, presets, libraryAgents}: {
  session: Conversation; controls: ReactNode; presets: string[]; libraryAgents: string[];
}) {
  const { state, connected, error, refresh, send, stop, setReception, compactAgent, search } = useHarness(session.id);
  const [traceOpen, setTraceOpen] = useState(true);
  const [settingsRequest, setSettingsRequest] = useState<{agent?: string} | null>(null);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [viewingAgent, setViewingAgent] = useState<string | null>(null);
  const active = state?.tasks.filter((task) => task.status === "active").length ?? 0;
  const running = state?.running.length ?? 0;

  async function handleSend(text: string, requestId?: string) {
    const command = text.trim();
    if (/^(?:\/permission(?:\s|$)|\/help\s+\/?permission$)/i.test(command)) {
      toast.info("权限入口已改为 /permissions。");
      return true;
    }
    if (/^\/permissions\s+\S/i.test(command)) {
      toast.error("用法：/permissions（不接收参数）。");
      return false;
    }
    if (/^\/help\s+\/?permissions$/i.test(command)) {
      toast.info("/permissions", {
        description: "查看并设置当前会话权限。切换档位将废止本会话旧派发，不发送聊天消息。",
        duration: 12000,
      });
      return true;
    }
    if (/^\/permissions$/i.test(command)) {
      setPermissionsOpen(true);
      return true;
    }
    try {
      const result = await send(text, requestId);
      const label = (result.kind && COMMAND_LABELS[result.kind]) || "已发送";
      toast.success(result.deferred ? `${label}（记录模式，未唤醒模型）` : label);
      return true;
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : String(reason));
      return false;
    }
  }

  async function handleStop() {
    try {
      const result = await stop();
      toast.success(`已停止 ${result.stopped.length} 个会话`);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function handleCompact(agent: string) {
    try {
      const result = await compactAgent(agent);
      toast.success(result.status === 'compacted' ? `${agent} 上下文已压缩，原始历史保留` : `${agent} 暂无可压缩的旧上下文`);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : String(reason));
      throw reason;
    }
  }

  async function handleReception(agent: string, blocked: boolean) {
    try {
      await setReception(agent, blocked);
      toast.success(blocked ? `${agent} 已屏蔽，当前运行已中止` : `${agent} 已恢复接收，不补投旧消息`);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : String(reason));
      throw reason;
    }
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden font-mono">
      <header className="terminal-gutter z-20 flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="hidden truncate text-sm font-semibold sm:inline">TeamHarness</span>
        </div>
        <HarnessAdminControl />
        <AgentLibraryControl />
        {controls}

        <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-3">
          <ConnectionBadge connected={connected} canRun={state?.can_run ?? false} />
          <span className="hidden border-l border-border pl-3 text-[10.5px] text-muted-foreground sm:inline">
            {state?.participants.length ?? 0} Agents
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void handleStop()}
            className="gap-1.5 text-[11.5px] text-rose-200 hover:bg-rose-400/10 hover:text-rose-100"
          >
            <Square className="size-3" />
            停止
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-expanded={traceOpen}
            aria-label={traceOpen ? "收起工作交互流" : "展开工作交互流"}
            onClick={() => setTraceOpen((open) => !open)}
            className="border-white/[0.08]"
          >
            <PanelRight className="size-3.5" />
          </Button>
        </div>
      </header>

      <div
        className={cn(
          "relative grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] transition-[grid-template-columns] duration-200 ease-out motion-reduce:transition-none",
          traceOpen
            ? "lg:grid-cols-[minmax(0,1fr)_400px]"
            : "lg:grid-cols-[minmax(0,1fr)_0px]",
        )}
      >
        <section aria-labelledby="chat-title" className="relative z-10 flex min-h-0 min-w-0 flex-col">
          <div className="terminal-gutter border-b border-border py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h1 id="chat-title" className="text-sm font-semibold"><span aria-hidden="true" className="mr-2 text-primary">&gt;</span>对话</h1>
              <div className="flex items-center gap-2">
                {running > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-primary">
                    <Activity className="size-3" />
                    {running} 运行中
                  </span>
                )}
                <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span className={cn("size-1.5 rounded-full", active ? "bg-emerald-300" : "bg-muted-foreground/40")} />
                  {active ? `${active} 个进行中的任务` : "没有进行中的任务"}
                </span>
              </div>
            </div>
          </div>

          {viewingAgent ? (
            <ContextViewer sessionId={session.id} agent={viewingAgent}
              onBack={() => setViewingAgent(null)} />
          ) : (
            <>
              {state
                ? <ChatStream state={state} />
                : error
                  ? (
                    <div role="alert" className="terminal-gutter flex min-h-0 flex-1 flex-col items-start gap-2 py-6 text-sm">
                      <p className="text-rose-300">会话状态加载失败：{error}</p>
                      <button type="button" onClick={() => void refresh(true)}
                        className="rounded-sm border border-border px-3 py-1.5 text-xs hover:bg-white/[0.04]">重试</button>
                    </div>
                  )
                  : <LoadingState />}
              <Composer onSend={handleSend} disabled={!state} participants={state?.participants ?? []} presets={presets}
                libraryAgents={libraryAgents} />
            </>
          )}
        </section>

        {traceOpen && (
          <button
            type="button"
            aria-label="关闭工作交互流"
            onClick={() => setTraceOpen(false)}
            className="fixed inset-0 z-30 bg-black/60 backdrop-blur-sm lg:hidden"
          />
        )}

        <div
          inert={!traceOpen}
          className={cn(
            "z-40 flex min-h-0 min-w-0 flex-col overflow-hidden bg-card transition-transform duration-200 ease-out motion-reduce:transition-none",
            "fixed inset-y-0 right-0 w-[min(92vw,420px)] lg:static lg:w-auto lg:translate-x-0",
            traceOpen
              ? "translate-x-0 border-l border-border"
              : "invisible translate-x-full lg:translate-x-0",
          )}
        >
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setPermissionsOpen(true)}>会话权限</Button>
            <AgentSettingsControl sessionId={session.id} participants={state?.participants}
              request={settingsRequest} onOpen={() => setSettingsRequest({})} onClose={() => setSettingsRequest(null)} />
            <SessionAdminControl sessionId={session.id} participants={state?.participants}
              workspace={session.workspace} />
          </div>
          {state ? (
            <WorkTrace
              sessionId={session.id}
              state={state}
              onReceptionChange={handleReception}
              onCompact={handleCompact}
              onSelectAgent={(agent) => setViewingAgent(agent)}
              onSearch={search}
              onClose={() => setTraceOpen(false)}
            />
          ) : (
            <div className="space-y-3 p-4">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-28 w-full" />
              <Skeleton className="h-28 w-full" />
            </div>
          )}
        </div>
      </div>
      {permissionsOpen && <SessionPermissionDialog sessionId={session.id} onClose={() => setPermissionsOpen(false)} />}
    </div>
  );
}
