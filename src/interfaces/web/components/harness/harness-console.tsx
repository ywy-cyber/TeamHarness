"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { PanelRight, Square, Terminal } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { COMMAND_LABELS, goalLabels, goalRoundLabel, agentLibrary, conversations, mergeAgentIds, type AgentVersion, type Conversation, type ConversationCatalog } from "@/lib/harness-api";
import { AgentColorsContext, type AgentColors } from "@/lib/agent-theme";
import { moveAgent, orderedAgents } from "@/lib/agent-order";
import type { MessageReply } from "@/lib/message-reply";
import { harnessApi } from "@/lib/harness-api";
import { AgentActivity, ChatStream } from "@/components/harness/chat-stream";
import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { ContextViewer } from "@/components/harness/context-viewer";
import type { MessageTarget } from "@/lib/transcript-location";
import { SessionPermissionDialog } from "@/components/harness/session-permission";
import { MemberWorkspaceConfig } from "@/components/harness/member-workspace-config";
import { MemberToolsPanel } from "@/components/harness/member-tools";
import { Composer, type ComposerDraft } from "@/components/harness/composer";
import { ConversationControls } from "@/components/harness/conversation-controls";
import { ConversationDrawer, DeleteConversation } from "@/components/harness/conversation-manager";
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
const emptyDraft: ComposerDraft = {text: "", reply: null, sending: false};

export function HarnessConsole() {
  const [catalog, setCatalog] = useState<ConversationCatalog | null>(null);
  const [current, setCurrent] = useState(defaultSession);
  const [drafts, setDrafts] = useState(() => new Map<string, ComposerDraft>());
  const [initialized, setInitialized] = useState(false);
  const [libraryVersions, setLibraryVersions] = useState<AgentVersion[]>([]);

  useEffect(() => {
    let active = true;
    let loading = false;
    const load = (initial: boolean) => {
      if (loading) return;
      loading = true;
      void conversations.list().then((result) => {
        if (!active) return;
        if (initial) {
          const id = new URLSearchParams(location.search).get("session");
          setCurrent(result.sessions.find((session) => session.id === id) ?? defaultSession);
        } else {
          setCurrent((previous) => {
            const latest = result.sessions.find(session => session.id === previous.id);
            if (latest) return latest;
            const url = new URL(location.href);
            url.searchParams.delete("session");
            history.replaceState(null, "", url);
            return defaultSession;
          });
        }
        setCatalog(result);
      }).catch((reason) => {
        if (active) setCatalog(previous => previous && {...previous, activity: undefined});
        if (active && initial) toast.error(`会话列表加载失败：${reason instanceof Error ? reason.message : String(reason)}`);
      }).finally(() => {
        loading = false;
        if (active && initial) setInitialized(true);
      });
    };
    load(true);
    const timer = setInterval(() => { if (!document.hidden) load(false); }, 2500);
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

  const [agentColors, setAgentColors] = useState<AgentColors>();

  useEffect(() => {
    let controller: AbortController | undefined;
    const load = () => {
      controller?.abort();
      const next = new AbortController();
      controller = next;
      void harnessApi().read(next.signal).then(config => {
        if (!next.signal.aborted) setAgentColors(config.agent_colors);
      }).catch(() => { /* 色彩读取失败不影响用户操作；保留最近一次可用的配置。 */ });
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      controller?.abort();
      window.removeEventListener("focus", load);
    };
  }, []);

  function select(session: Conversation) {
    const url = new URL(location.href);
    if (session.id === "default") url.searchParams.delete("session");
    else url.searchParams.set("session", session.id);
    history.replaceState(null, "", url);
    setCurrent(session);
  }

  function deleted(id: string) {
    setDrafts(previous => {
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
    setCatalog(previous => previous && {...previous, sessions: previous.sessions.filter(item => item.id !== id)});
    if (new URLSearchParams(location.search).get("session") === id) select(defaultSession);
  }

  function updateDraft(id: string, update: (previous: ComposerDraft) => ComposerDraft) {
    setDrafts(previous => {
      const before = previous.get(id) ?? emptyDraft;
      const after = update(before);
      if (before === after) return previous;
      const next = new Map(previous);
      if (after.text || after.reply || after.sending) next.set(id, after);
      else next.delete(id);
      return next;
    });
  }

  if (!initialized) return (
    <div className="flex h-dvh flex-col font-mono" aria-label="正在加载会话"><LoadingState /></div>
  );
  return (
    <AgentColorsContext.Provider value={agentColors}>
    <div className="flex h-dvh overflow-hidden">
    <ConversationDrawer sessions={catalog?.sessions ?? [current]} activity={catalog?.activity} current={current.id} onSelect={select} onDeleted={deleted} />
    <div className="min-w-0 flex-1">
    <ConversationWorkspace key={current.id} session={current}
      onDeleted={deleted}
      draft={drafts.get(current.id) ?? emptyDraft}
      updateDraft={update => updateDraft(current.id, update)}
      libraryAgents={mergeAgentIds([], libraryVersions.map((version) => version.id))}
      presets={catalog?.presets.map((preset) => preset.id) ?? []}
      controls={<ConversationControls catalog={catalog} current={current} onSelect={select} onDeleted={deleted}
        libraryVersions={libraryVersions}
        onChanged={(next) => {
          setCatalog(next);
          const active = next.sessions.find(session => session.id === current.id) ?? next.sessions[0];
          if (active) select(active);
        }}
        onCreated={(session) => {
          setCatalog((previous) => previous ? {
            ...previous, sessions: [previous.sessions[0], session, ...previous.sessions.slice(1)],
          } : previous);
          select(session);
        }} />}
    />
    </div>
    </div>
    </AgentColorsContext.Provider>
  );
}

function ConversationWorkspace({session, controls, presets, libraryAgents, onDeleted, draft, updateDraft}: {
  onDeleted: (id: string) => void;
  session: Conversation; controls: ReactNode; presets: string[]; libraryAgents: string[];
  draft: ComposerDraft;
  updateDraft: (update: (previous: ComposerDraft) => ComposerDraft) => void;
}) {
  const { state, connected, error, refresh, send, stop, setReception } = useHarness(session.id);
  const orderKey = `teamharness:agent-order:${session.id}`;
  const [agentOrder, setAgentOrder] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(orderKey) ?? "[]");
      return Array.isArray(saved) && saved.every(name => typeof name === "string") ? saved : [];
    } catch { return []; }
  });
  const displayState = state && {...state, agents: orderedAgents(state.agents, agentOrder)};
  function reorderAgent(source: string, target: string) {
    if (!displayState) return;
    const names = displayState.agents.map(member => member.agent);
    const next = moveAgent(names, source, target);
    if (next === names) return;
    setAgentOrder(next);
    try { localStorage.setItem(orderKey, JSON.stringify(next)); }
    catch { toast.warning("浏览器无法保存排序，本次显示已更新。"); }
  }
  const [panelWidth, setPanelWidth] = useState(400);
  function resizePanel(width: number) {
    setPanelWidth(Math.max(320, Math.min(width, window.innerWidth * 0.6, 960)));
  }
  const [traceOpen, setTraceOpen] = useState(() => window.matchMedia("(min-width: 1024px)").matches);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [viewer, setViewer] = useState<{agent: string; target?: MessageTarget} | null>(null);
  function beginReply(message: MessageReply) {
    setViewer(null);
    updateDraft(previous => ({...previous, reply: message}));
  }
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  const active = state?.goals?.filter(goal => goal.status === "running").length ?? 0;
  const background = connected && state?.run_status !== "offline" ? state?.pending_async_tools ?? 0 : 0;
  const backgroundGoals = state?.goals?.filter(goal => state.background_goal_ids?.includes(goal.id)) ?? [];
  const backgroundLabel = backgroundGoals.length
    ? `后台正在运行的目标：${backgroundGoals.map(goal => `${goal.id} ${goal.objective}`).join("；")}`
    : `${background} 个后台工具正在运行`;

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
    const pending = /^\/compact\s+@/i.test(command) ? toast.loading("正在压缩上下文…") : undefined;
    try {
      const result = await send(text, requestId);
      if (result.kind === "compact" && result.results) {
        const failed = result.results.filter(item => item.status === "failed").length;
        const notify = failed ? toast.error : toast.success;
        notify(failed ? `上下文压缩：${failed} 位成员失败` : "上下文压缩结果", {
          description: <div className="max-h-60 overflow-auto">{result.results.map(item => (
            <p key={item.agent}>@{item.agent} · {item.status === "compacted" ? "已压缩" :
              item.status === "not_needed" ? "无需压缩" : item.error}</p>
          ))}</div>,
          duration: 12000,
        });
        return true;
      }
      if (result.kind === "goal" && /^\/goal\s+list$/i.test(command) && result.goals) {
        toast.info(result.goals.length ? `目标列表（${result.goals.length}）` : "当前会话暂无目标", {
          description: <div className="max-h-60 overflow-auto">{result.goals.map(goal => (
            <p key={goal.id}>{goal.id} · {goal.objective} · {goal.agents.join("、")} · {goalLabels[goal.status]} {goalRoundLabel(goal)}</p>
          ))}</div>,
          duration: 12000,
        });
        return true;
      }
      const label = (result.kind && COMMAND_LABELS[result.kind]) || "已发送";
      toast.success(result.deferred ? `${label}（记录模式，未唤醒模型）` : label);
      return true;
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      if (pending !== undefined) toast.dismiss(pending);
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

  async function handleReception(agent: string, blocked: boolean) {
    try {
      await setReception(agent, blocked);
      toast.success(blocked ? `${agent} 已暂停活动，当前运行已中止` : `${agent} 已恢复活动，不补投旧消息`);
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : String(reason));
      throw reason;
    }
  }

  const settingsLink = <Link className={buttonVariants({variant: "outline", size: "sm"})}
    href={session.id === "default" ? "/settings/" : `/settings/?session=${encodeURIComponent(session.id)}`}>Harness 管理</Link>;
  if (!state || typeof state.permission?.valid !== "boolean") return <div className="flex h-dvh flex-col gap-4 p-4">
    <header className="flex gap-2">{settingsLink}{controls}</header>
    <p role="status">{error || state ? "暂时无法获取会话状态，尚未完成配置校验。" : "正在获取会话状态…"}</p>
    {error && <p className="text-sm text-muted-foreground">{error}</p>}
    {(error || state) && <Button className="self-start" onClick={() => void refresh(true)}>重新获取状态</Button>}
  </div>;
  if (state.permission.valid === false) return (
    <div className="flex h-dvh flex-col gap-4 p-4">
      <header className="flex gap-2">{settingsLink}{controls}</header>
      <h1>会话配置无效，不能进入对话</h1>
      <p>{error || "当前权限档位缺失或不可用，请在会话设置中选择可用权限。"}</p>
      <Button onClick={() => setPermissionsOpen(true)}>会话设置</Button>
      <Button onClick={() => void handleStop()}>停止在途工作</Button>
      <DeleteConversation session={session} onDeleted={onDeleted} />
      {permissionsOpen && <SessionPermissionDialog sessionId={session.id} workspace={session.workspace} onClose={() => {
        setPermissionsOpen(false); void refresh();
      }} />}
    </div>
  );
  return (
    <div className="flex h-dvh flex-col overflow-hidden font-mono">
      <header className="terminal-gutter z-20 flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="hidden truncate text-sm font-semibold sm:inline">TeamHarness</span>
        </div>
        {settingsLink}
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

      {state && (state.participants.length > (state.concurrency ?? state.participants.length)) && (
        <div role="alert" className="terminal-gutter border-b border-amber-300/40 bg-amber-300/10 px-3 py-2 text-[11.5px] text-amber-200">
          当前会话 {state.participants.length} 个 Agent，超过并发上限 {state.concurrency}：多出的 Agent 会排队等待，出现消息堵塞。
          请在「会话权限」里调高并发上限，或移除多余成员。
        </div>
      )}
      <div
        className={cn(
          "relative grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)]",
          traceOpen
            ? "lg:grid-cols-[minmax(0,1fr)_min(60%,var(--panel-width))]"
            : "lg:grid-cols-[minmax(0,1fr)_0px]",
        )}
        style={{"--panel-width": `${panelWidth}px`} as React.CSSProperties}
      >
        <section aria-labelledby="chat-title" className="relative z-10 flex min-h-0 min-w-0 flex-col">
          {traceOpen && <div role="separator" aria-label="调整侧栏宽度" aria-orientation="vertical"
            tabIndex={0} aria-valuenow={Math.round(panelWidth)} aria-valuemin={320} aria-valuemax={960}
            className="absolute inset-y-0 -right-1 z-50 hidden w-2 cursor-col-resize touch-none select-none hover:bg-primary/30 focus-visible:bg-primary/30 lg:block"
            onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
            onPointerMove={event => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                resizePanel(event.currentTarget.parentElement!.parentElement!.getBoundingClientRect().right - event.clientX);
              }
            }}
            onKeyDown={event => {
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                resizePanel(panelWidth + (event.key === "ArrowLeft" ? 20 : -20));
              }
            }} />}
          <div className="terminal-gutter border-b border-border py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h1 id="chat-title" className="text-sm font-semibold"><span aria-hidden="true" className="mr-2 text-primary">&gt;</span>对话</h1>
              <div className="ml-auto flex min-w-0 items-center gap-3">
                {(active > 0 || !background) && <span className="hidden shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground sm:inline-flex">
                  <span className={cn("size-1.5 rounded-full", active ? "bg-emerald-300" : "bg-muted-foreground/40")} />
                  {active ? `${active} 个进行中的目标` : "没有进行中的目标"}
                </span>}
                {background > 0 && <span className="min-w-0 truncate text-[11px] font-medium text-orange-800 dark:text-orange-300"
                  title={backgroundLabel}>{backgroundLabel}</span>}
                {displayState && <AgentActivity key={session.id} state={displayState} connected={connected}
                  onSelectAgent={(agent) => setViewer({agent})} />}
              </div>
            </div>
          </div>

          {viewer && (
            <ContextViewer key={`${session.id}:${viewer.agent}:${viewer.target?.messageId}`} sessionId={session.id}
              agent={viewer.agent} target={viewer.target} onBack={() => setViewer(null)} onReply={beginReply} />
          )}
          <div className={viewer ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
              {state
                ? <ChatStream state={state} onReply={beginReply} onOpenMessage={(agent, messageId) => {
                  const message = state.messages.find(item => item.source === agent && item.id === messageId);
                  const dispatch = message?.external_id?.match(/^(?:r4|stop):(\d+):/)?.[1];
                  setViewer({agent, target: {messageId, seq: message?.seq, dispatch: dispatch ? Number(dispatch) : undefined}});
                }} />
                : error
                  ? (
                    <div role="alert" className="terminal-gutter flex min-h-0 flex-1 flex-col items-start gap-2 py-6 text-sm">
                      <p className="text-rose-300">会话状态加载失败：{error}</p>
                      <button type="button" onClick={() => void refresh(true)}
                        className="rounded-sm border border-border px-3 py-1.5 text-xs hover:bg-white/[0.04]">重试</button>
                    </div>
                  )
                  : <LoadingState />}
              <Composer onSend={handleSend} draft={draft} updateDraft={updateDraft} disabled={!state} participants={state?.participants ?? []} presets={presets}
                libraryAgents={libraryAgents} />
          </div>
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
            <Button type="button" variant="outline" size="sm" onClick={() => setPermissionsOpen(true)}>会话设置</Button>
            <span className="text-[11px] text-muted-foreground">成员配置在右侧 Agent 卡片的「修改配置」里</span>
          </div>
          {displayState ? (
            <WorkTrace
              onGoal={handleSend}
              state={displayState}
              onReorder={reorderAgent}
              onReceptionChange={handleReception}
              onEditAgent={(agent) => setEditingAgent(agent)}
              onSelectAgent={(agent) => setViewer({agent})}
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
      {permissionsOpen && <SessionPermissionDialog sessionId={session.id} workspace={session.workspace}
        deleteControl={<DeleteConversation session={session} onDeleted={onDeleted} />}
        onClose={() => setPermissionsOpen(false)} />}
      {editingAgent && <AgentConfigDialog sessionId={session.id} agent={editingAgent}
        onClose={() => setEditingAgent(null)} />}
    </div>
  );
}

function AgentConfigDialog({sessionId, agent, onClose}: {sessionId: string; agent: string; onClose: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  return <dialog ref={dialog} onClose={onClose} aria-label={`修改 ${agent} 配置`}
    className="settings-dialog">
    <div className="settings-dialog-header">
      <h2>{agent} 配置 <span className="align-middle text-xs font-normal text-muted-foreground">当前会话</span></h2>
      <Button type="button" size="sm" variant="ghost" onClick={() => dialog.current?.close()}>关闭</Button>
    </div>
    <MemberWorkspaceConfig key={`${sessionId}:${agent}`} sessionId={sessionId} agent={agent} />
    <MemberToolsPanel sessionId={sessionId} agent={agent} />
  </dialog>;
}
