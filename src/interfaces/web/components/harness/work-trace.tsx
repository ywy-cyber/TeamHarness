"use client";

import { useContext, useMemo, useState, type ComponentType } from "react";
import {
  ArrowRight,
  Check,
  Inbox,
  Search,
  Sparkles,
  X,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { AgentColorsContext, agentTheme } from "@/lib/agent-theme";
import { RunTracePanel } from "@/components/harness/run-trace-panel";
import {
  clock,
  goalLabels,
  statusLabel,
  streamLabel,
  streamSummary,
  type DirectMessage,
  type HarnessState,
  type LedgerEvent,
  type SearchResult,
  type Task,
} from "@/lib/harness-api";

function tone(status: string) {
  switch (status) {
    case "active":
    case "running":
      return "border-emerald-300/25 bg-emerald-400/10 text-emerald-200";
    case "done":
      return "border-sky-300/25 bg-sky-400/10 text-sky-200";
    case "review_pending":
    case "waiting":
      return "border-amber-300/25 bg-amber-400/10 text-amber-200";
    case "rejected":
    case "error":
      return "border-rose-300/25 bg-rose-400/10 text-rose-200";
    default:
      return "border-white/[0.08] bg-white/[0.04] text-muted-foreground";
  }
}

export function StatusPill({ status, className }: { status: string; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-sm border px-1.5 py-0.5 text-[10px] font-medium",
        tone(status),
        className,
      )}
    >
      <span className="size-1 rounded-full bg-current" />
      {statusLabel(status)}
    </span>
  );
}

function EmptyHint({
  icon: Icon,
  title,
  hint,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  hint: string;
}) {
  return (
    <div className="flex flex-col items-start gap-2 border-l border-border px-3 py-4">
      <Icon className="size-5 text-muted-foreground/60" />
      <p className="text-[12px] text-muted-foreground">{title}</p>
      <p className="text-[10.5px] text-muted-foreground/60">{hint}</p>
    </div>
  );
}

function EventRow({ event }: { event: LedgerEvent }) {
  return (
    <div className="flex items-start gap-2">
      <span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", tone(event.status).includes("emerald") ? "bg-emerald-300" : tone(event.status).includes("sky") ? "bg-sky-300" : tone(event.status).includes("amber") ? "bg-amber-300" : "bg-muted-foreground/50")} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{event.id}</span>
          <span className="truncate text-[11.5px] text-foreground/80">{event.title}</span>
        </div>
        <p className="text-[10.5px] text-muted-foreground/70">
          {event.kind === "plan" ? "计划" : "事项"}
          {event.assignee.length ? ` · ${event.assignee.join("、")}` : ""} · {statusLabel(event.status)}
        </p>
      </div>
    </div>
  );
}

type GoalActions = { onGoal: (command: string) => Promise<boolean> };
type Goal = NonNullable<HarnessState["goals"]>[number];


function GoalRow({ goal, onGoal }: { goal: Goal } & GoalActions) {
  const [pending, setPending] = useState(false);
  const running = goal.status === "running";
  async function control(action: "pause" | "resume" | "cancel") {
    if (pending) return;
    setPending(true);
    try {
      await onGoal(`/goal ${action} ${goal.id}`);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="space-y-1 border-t border-border pt-2 text-[11px]">
      <p>{goal.id} · {goalLabels[goal.status]} · {goal.round}/{goal.max_rounds} 轮</p>
      <p className="text-muted-foreground">{goal.agents.join("、")}</p>
      {goal.reason && <p>{goal.reason}</p>}
      {(running || goal.status === "paused" || goal.status === "blocked") && (
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" disabled={pending}
            onClick={() => control(running ? "pause" : "resume")}>{running ? "暂停" : "恢复"}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={pending}
            onClick={() => control("cancel")}>取消目标</Button>
        </div>
      )}
    </div>
  );
}

function TaskCard({ task, events, goals, onGoal }: { task: Task; events: LedgerEvent[]; goals: Goal[] } & GoalActions) {
  const active = task.status === "active";
  return (
    <article className={cn(
      "space-y-2 border-b border-l border-border px-3 py-3 wrap-anywhere",
      active && "border-l-primary/60",
    )}>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="font-mono text-[10px] text-muted-foreground">{task.id}</p>
              <h3 className="truncate text-[13px] font-medium leading-snug">{task.title}</h3>
            </div>
            <StatusPill status={task.status} />
          </div>
          <p className="text-[12px] leading-relaxed text-foreground/75">{task.goal}</p>
          <p className="text-[11px] leading-relaxed text-muted-foreground">验收：{task.acceptance}</p>
          <div className="flex flex-wrap gap-1 text-[10px] text-muted-foreground">
            <span>负责人 {task.owner}</span>
            <span>· 优先级 {task.priority}</span>
            <span>· 版本 {task.revision}</span>
          </div>
          {goals.map(goal => <GoalRow key={goal.id} goal={goal} onGoal={onGoal} />)}
          {events.length > 0 && (
            <div className="space-y-1.5 border-t border-white/[0.06] pt-2">
              {events.map((event) => (
                <EventRow key={event.id} event={event} />
              ))}
            </div>
          )}
          {active ? (
            <p className="rounded-lg bg-emerald-400/[0.06] px-2 py-1 font-mono text-[10.5px] text-emerald-200/80">
              /satisfy_task {task.id} 结项证据
            </p>
          ) : task.close_evidence ? (
            <p className="text-[10.5px] leading-relaxed text-muted-foreground">
              结项证据：{task.close_evidence}
            </p>
          ) : null}
    </article>
  );
}

function TaskPanel({ state, onGoal }: { state: HarnessState } & GoalActions) {
  const tasks = useMemo(
    () => [...state.tasks].sort((left, right) => right.created_at - left.created_at),
    [state.tasks],
  );
  const loose = state.events.filter((event) => !event.task_id);

  return (
    <div className="space-y-3 p-3">
      {!tasks.length && (
        <EmptyHint icon={Sparkles} title="没有任务" hint="用 /new_task 目标 @A @B 建立" />
      )}
      {tasks.map((task) => (
        <TaskCard
          key={task.id}
          task={task}
          goals={state.goals?.filter(goal => goal.task_id === task.id) ?? []}
          onGoal={onGoal}
          events={state.events.filter((event) => event.task_id === task.id)}
        />
      ))}
      {loose.length > 0 && (
        <section className="space-y-2 border-b border-border p-3 wrap-anywhere">
          <h3 className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
            独立事项
          </h3>
          {loose.map((event) => (
            <EventRow key={event.id} event={event} />
          ))}
        </section>
      )}
    </div>
  );
}

function MessageCard({ message }: { message: DirectMessage }) {
  const colors = useContext(AgentColorsContext);
  const mounted = [message.task_id, message.event_id].filter(Boolean);
  return (
    <article {...agentTheme(message.source, colors)} className="space-y-2 rounded-sm border-b border-border p-3 wrap-anywhere">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
          <span className="agent-identity font-medium text-foreground/85">{message.source}</span>
          <ArrowRight className="size-3 text-muted-foreground/60" />
          <span className="truncate text-muted-foreground">{message.targets.join("、")}</span>
        </div>
        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/60">
          {clock(message.created_at)}
        </span>
      </div>
      {mounted.length > 0 && (
        <p className="font-mono text-[10px] text-muted-foreground/70">{mounted.join(" · ")}</p>
      )}
      {message.points && message.points.length > 0 && (
        <ol className="space-y-1">
          {message.points.map((point) => (
            <li key={point.id} className="flex gap-1.5 text-[11.5px] leading-relaxed text-foreground/80">
              <Badge variant="outline" className="mt-0.5 h-4 shrink-0 border-white/[0.08] px-1 font-mono text-[9px]">
                {point.id}
              </Badge>
              <span>{point.text}</span>
            </li>
          ))}
        </ol>
      )}
      <p className="whitespace-pre-wrap text-[11.5px] leading-relaxed text-muted-foreground">
        {message.body}
      </p>
    </article>
  );
}

function MessagesPanel({ state }: { state: HarnessState }) {
  const messages = useMemo(
    () =>
      state.messages
        .filter((message) => ["direct", "reply", "handoff"].includes(message.kind))
        .slice(-100)
        .reverse(),
    [state.messages],
  );

  return (
    <div className="space-y-2 p-3">
      <p className="px-1 text-[10.5px] leading-relaxed text-muted-foreground/70">
        点对点消息对用户全部可见；Agent 只在收件箱看到发给自己的部分。
      </p>
      {!messages.length && (
        <EmptyHint icon={Inbox} title="还没有点对点消息" hint="Agent 之间的交流会出现在这里" />
      )}
      {messages.map((message) => (
        <MessageCard key={message.id} message={message} />
      ))}
    </div>
  );
}

function AgentsPanel({
  state,
  onReceptionChange,
  onSelectAgent,
  onEditAgent,
}: {
  state: HarnessState;
  onReceptionChange: (agent: string, blocked: boolean) => Promise<void>;
  onSelectAgent?: (agent: string) => void;
  onEditAgent?: (agent: string) => void;
}) {
  const colors = useContext(AgentColorsContext);
  const [pending, setPending] = useState<string | null>(null);
  async function toggle(agent: string, blocked: boolean) {
    if (pending) return;
    setPending(agent);
    try { await onReceptionChange(agent, blocked); }
    catch { /* 调用方统一显示错误；保留服务端投影，不乐观翻转。 */ }
    finally { setPending(null); }
  }
  return (
    <div className="space-y-2 p-3">
      <p className="px-1 text-[10.5px] leading-relaxed text-muted-foreground/70">
        成员由聊天原语增删：/add_agent @C · /remove_agent @C
      </p>
      {state.agents.map((agent) => {
        const running = agent.state === "running" || state.running.includes(agent.agent);
        return (
          <article
            key={agent.agent}
            {...agentTheme(agent.agent, colors)}
            className="relative rounded-sm border-b border-border p-3 wrap-anywhere"
          >
            <div className="flex items-center justify-between gap-2">
              {onSelectAgent ? (
                <button type="button" aria-label={`查看 ${agent.agent} 在当前会话下的上下文`}
                  onClick={() => onSelectAgent(agent.agent)}
                  className="agent-identity min-w-0 cursor-pointer text-left text-[12.5px] font-semibold after:absolute after:inset-0 after:rounded-sm after:content-[''] hover:underline focus-visible:outline-none focus-visible:after:outline focus-visible:after:outline-primary">
                  {agent.agent}
                </button>
              ) : <span className="agent-identity min-w-0 text-[12.5px] font-semibold">{agent.agent}</span>}
              <StatusPill status={running ? "running" : agent.state} />
            </div>
            <p className="mt-2 font-mono text-[10px] text-muted-foreground/70">
              chat {agent.chat_cursor} · inbox {agent.inbox_cursor}
            </p>
            <p className={cn("mt-1 text-[11px]", agent.blocked ? "text-amber-300" : "text-muted-foreground")}>
              {agent.blocked ? "已暂停活动 · 不接收消息" : "正在接收消息"}
            </p>
            <p className="mt-1 text-[10px] text-muted-foreground">
              自动压缩：{agent.compaction?.enabled ? "已启用" : "未启用"} · 检查点 {agent.compaction?.checkpoints ?? 0}
              {agent.compaction?.last_at && ` · ${new Date(agent.compaction.last_at).toLocaleString()}`}
            </p>
            <p className="mt-1 text-[10.5px] text-muted-foreground">
              上下文占用：
              {state.context_usage?.[agent.agent]
                ? `${state.context_usage[agent.agent].percent}%（约 ${state.context_usage[agent.agent].tokens} / ${state.context_usage[agent.agent].window} tokens）`
                : "未知"}
            </p>
            {onEditAgent && (
              <Button type="button" variant="outline" size="sm"
                className="relative z-10 mt-2 h-7 w-full text-[11px]"
                disabled={pending !== null}
                title="修改该成员在当前会话的思考程度、个人提示词与可用工具"
                onClick={() => onEditAgent(agent.agent)}>
                修改配置
              </Button>
            )}
            {
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="relative z-10 mt-2 h-7 w-full border-white/[0.08] text-[11px]"
                disabled={pending !== null}
                title={agent.blocked ? "恢复后仅接收新消息，不补投旧消息" : "中止当前运行，并停止接收用户及队友消息"}
                onClick={() => void toggle(agent.agent, !agent.blocked)}
              >
                {pending === agent.agent ? "处理中…" : agent.blocked ? "恢复活动" : "暂停活动"}
              </Button>
            }
          </article>
        );
      })}
    </div>
  );
}

function SearchPanel({
  participants,
  onSearch,
}: {
  participants: string[];
  onSearch: (query: string, include: string[]) => Promise<SearchResult>;
}) {
  const [query, setQuery] = useState("");
  const [include, setInclude] = useState<string[]>([]);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event?: React.FormEvent) {
    event?.preventDefault();
    if (!query.trim() || pending) return;
    setPending(true);
    setError(null);
    try {
      setResult(await onSearch(query.trim(), include));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-3 p-3">
      <form onSubmit={submit} className="space-y-2">
        <Input
          id="trace-search"
          name="query"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="按标题、正文、编号检索…"
          className="h-8 border-white/[0.08] bg-white/[0.03] text-[12px]"
        />
        <div className="flex flex-wrap gap-1.5">
          {participants.map((agent) => {
            const selected = include.includes(agent);
            return (
              <button
                key={agent}
                type="button"
                onClick={() =>
                  setInclude((current) =>
                    current.includes(agent)
                      ? current.filter((item) => item !== agent)
                      : [...current, agent],
                  )
                }
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] transition-colors",
                  selected
                    ? "border-emerald-300/30 bg-emerald-400/10 text-emerald-200"
                    : "border-white/[0.08] bg-white/[0.02] text-muted-foreground hover:text-foreground",
                )}
              >
                {selected && <Check className="size-3" />}
                {agent} 会话
              </button>
            );
          })}
        </div>
        <Button type="submit" size="sm" className="h-7 w-full text-[11px]" disabled={pending || !query.trim()}>
          <Search className="size-3.5" />
          {pending ? "检索中…" : "检索"}
        </Button>
      </form>
      {error && <p className="text-[11px] text-rose-300">{error}</p>}
      {result && !result.hits.length && !result.sessions?.length && (
        <EmptyHint icon={Search} title="没有命中" hint="中文两字词会降级为包含匹配" />
      )}
      <div className="space-y-2">
        {result?.hits.map((hit, index) => (
          <article key={`${hit.kind}-${hit.ref_id ?? index}`} className="border-b border-border p-3 wrap-anywhere">
            <p className="font-mono text-[10px] text-muted-foreground/70">
              {hit.source === "user" || hit.kind === "system" ? streamLabel(hit) : hit.kind} · {hit.ref_id ?? ""}
            </p>
            <p className="mt-1 text-[11.5px] leading-relaxed text-foreground/80">{streamSummary(hit)}</p>
          </article>
        ))}
        {result?.sessions?.map((session) => (
          <article key={session.session_id} className="space-y-1.5 border-b border-border p-3 wrap-anywhere">
            <p className="font-mono text-[10px] text-sky-200/80">
              会话 {session.agent} · {session.session_id}
            </p>
            {session.messages.map((message, index) => (
              <p key={index} className="text-[11px] leading-relaxed text-foreground/75">
                <span className="text-muted-foreground">{message.role === "user" ? "输入" : message.role}：</span>
                {message.text}
              </p>
            ))}
          </article>
        ))}
      </div>
    </div>
  );
}

export function WorkTrace({
  onGoal,
  sessionId,
  state,
  onReceptionChange,
  onEditAgent,
  onSelectAgent,
  onSearch,
  onClose,
}: {
  sessionId: string;
  state: HarnessState;
  onReceptionChange: (agent: string, blocked: boolean) => Promise<void>;
  onEditAgent?: (agent: string) => void;
  onSelectAgent?: (agent: string) => void;
  onSearch: (query: string, include: string[]) => Promise<SearchResult>;
  onGoal: GoalActions["onGoal"];
  onClose: () => void;
}) {
  return (
    <aside aria-labelledby="trace-title" className="flex h-full min-h-0 flex-col bg-card">
      <header className="flex items-start justify-between gap-3 border-b border-white/[0.06] px-4 py-3">
        <h2 id="trace-title" className="self-center text-[13px] font-semibold">
          <span aria-hidden="true" className="mr-2 text-primary">#</span>工作交互流
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onClose}
          aria-label="收起侧栏"
          className="text-muted-foreground"
        >
          <X className="size-3.5" />
        </Button>
      </header>
      <Tabs defaultValue="tasks" className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList variant="line" className="mx-3 mt-2 w-auto">
          <TabsTrigger value="tasks" className="text-[11px]">
            任务
            <span className="text-[9.5px] text-muted-foreground">{state.tasks.length}</span>
          </TabsTrigger>
          <TabsTrigger value="search" className="text-[11px]">
            检索
          </TabsTrigger>
          <TabsTrigger value="messages" className="text-[11px]">
            点对点
          </TabsTrigger>
          <TabsTrigger value="agents" className="text-[11px]">
            Agent
          </TabsTrigger>
          <TabsTrigger value="runs" className="text-[11px]">
            运行轨迹
          </TabsTrigger>
        </TabsList>
        <TabsContent value="tasks" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <TaskPanel state={state} onGoal={onGoal} />
          </ScrollArea>
        </TabsContent>
        <TabsContent value="search" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <SearchPanel participants={state.participants} onSearch={onSearch} />
          </ScrollArea>
        </TabsContent>
        <TabsContent value="messages" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <MessagesPanel state={state} />
          </ScrollArea>
        </TabsContent>
        <TabsContent value="agents" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <AgentsPanel state={state} onReceptionChange={onReceptionChange} onEditAgent={onEditAgent} onSelectAgent={onSelectAgent} />
          </ScrollArea>
        </TabsContent>
        <TabsContent value="runs" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <RunTracePanel sessionId={sessionId} />
          </ScrollArea>
        </TabsContent>
      </Tabs>
    </aside>
  );
}
