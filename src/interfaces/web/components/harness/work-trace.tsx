"use client";

import { useContext, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import {
  ArrowRight,
  CircleHelp,
  GripVertical,
  Inbox,
  Sparkles,
  X,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { MessageContent } from "./message-content";
import { categories, channels, filterEvents, isPlainEvent } from "./event-filter";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { AgentColorsContext, agentTheme } from "@/lib/agent-theme";
import {
  clock,
  goalLabels,
  goalRoundLabel,
  statusLabel,
  type DirectMessage,
  type HarnessState,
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

type GoalActions = { onGoal: (command: string) => Promise<boolean> };
type Goal = NonNullable<HarnessState["goals"]>[number];

function GoalDeadline({ end }: { end: number }) {
  const [now, setNow] = useState<number>();
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = now === undefined ? null : Math.max(0, Math.ceil((end - now) / 1000));
  return <span> · 截止 {new Date(end).toLocaleString()}{seconds !== null && ` · 剩余 ${Math.floor(seconds / 60)}分${seconds % 60}秒`}</span>;
}


function GoalRow({ goal, onGoal }: { goal: Goal } & GoalActions) {
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  async function revise() {
    if (pending || !draft?.trim() || draft.trim() === goal.objective) return;
    setPending(true);
    try {
      if (await onGoal(`/goal edit ${goal.id} ${JSON.stringify(draft.trim())}`)) setDraft(null);
    } finally { setPending(false); }
  }
  const running = goal.status === "running";
  const memberLabels = {pending: "等待执行槽", running: "执行中", waiting: "等待答复",
    wait: "待命", external: "等待外部条件", continue: "申请续跑",
    reported: "本轮已报告", done: "已确认完成", exhausted: "已确认无可推进工作", blocked: "受阻"};
  async function control(action: "pause" | "resume" | "cancel" | "blocking" | "nonblocking") {
    if (pending) return;
    setPending(true);
    try {
      await onGoal(`/goal ${action} ${goal.id}`);
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="space-y-2 rounded-lg border border-border bg-background/40 p-3 text-[13px] leading-relaxed wrap-anywhere">
      <p title="全员确认完成才达成目标。非阻塞目标全员确认无可推进工作时转为受阻。确认跨轮保留，可由本人撤回；意见不同则共同复核。"
        className={cn("text-[11px] font-medium tabular-nums", running && "text-primary")}>{goal.id} · {goalLabels[goal.status]} · {goalRoundLabel(goal)}</p>
      {(goal.continuous || goal.deadline_at) && <p className="text-xs text-muted-foreground">
        {goal.continuous ? "持续推进" : "限时目标"}{goal.hold_until_deadline && " · 保持至截止"}
        {goal.deadline_at && !["completed", "cancelled", "limit"].includes(goal.status) && <GoalDeadline end={goal.deadline_at} />}
        {goal.next_review_at && ` · 下次复核 ${new Date(goal.next_review_at).toLocaleString()}`}
      </p>}
      {draft === null ? <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm font-medium">{goal.objective}</p>
        {goal.status !== 'cancelled' && goal.status !== 'limit' && <Button size="sm" variant="outline" disabled={pending}
          onClick={() => setDraft(goal.objective)}>编辑</Button>}
      </div> : <div className="space-y-2">
        <textarea aria-label={`编辑目标 ${goal.id}`} rows={5} value={draft} disabled={pending}
          onChange={event => setDraft(event.target.value)} className="w-full resize-y rounded-md border bg-background p-2 text-sm focus:border-primary" />
        <p className="text-xs text-muted-foreground">保留轮次、配额与截止时间，旧问题失效。待命、受阻或暂停时保存后须手动恢复。</p>
        <div className="flex gap-2">
          <Button size="sm" disabled={pending || !draft.trim() || draft.trim() === goal.objective} onClick={revise}>保存修改</Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => setDraft(null)}>放弃修改</Button>
        </div>
      </div>}
      <p className="text-muted-foreground">{goal.agents.map(agent => {
        const status = goal.member_status?.[agent];
        const label = status && (running || goal.status === "idle" || goal.status === "blocked" || status === "done" || status === "exhausted" || status === "reported")
          ? memberLabels[status] : "";
        return label ? `${agent}（${label}）` : agent;
      }).join("、")}</p>
      {goal.reason && <p className="text-sm">{goal.reason}</p>}
      {draft === null && (running || goal.status === "idle" || goal.status === "paused" || goal.status === "blocked") && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="mr-auto flex items-center gap-1.5">
            <input type="checkbox" checked={!!goal.non_blocking} disabled={pending}
              onChange={() => control(goal.non_blocking ? "blocking" : "nonblocking")} />非阻塞
          </label>
          <Button type="button" size="sm" variant="outline" disabled={pending}
            onClick={() => control(running ? "pause" : "resume")}>{running ? "暂停" : "恢复"}</Button>
          {goal.status === "idle" && <Button size="sm" variant="outline" disabled={pending} onClick={() => control("pause")}>暂停复核</Button>}
          <Button type="button" size="sm" variant="ghost" disabled={pending}
            onClick={() => control("cancel")}>取消目标</Button>
        </div>
      )}
    </div>
  );
}

function GoalPanel({ state, onGoal }: { state: HarnessState } & GoalActions) {
  if (!state.goals?.length) return <EmptyHint icon={Sparkles} title="暂无目标" hint="用 /goal @A @B 目标文本 开始" />;
  return <div className="space-y-3 p-3">{state.goals.map(goal => <GoalRow key={goal.id} goal={goal} onGoal={onGoal} />)}</div>;
}
function MessageCard({ message }: { message: DirectMessage }) {
  const colors = useContext(AgentColorsContext);
  return (
    <article {...agentTheme(message.source, colors)} className="space-y-2 rounded-sm border-b border-border p-3 wrap-anywhere">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
          <span className="agent-identity font-medium text-foreground/85">{message.source}</span>
          {message.targets.length > 0 && !["speech", "team_broadcast"].includes(message.kind) && <>
            <ArrowRight className="size-3 shrink-0 text-muted-foreground/60" />
            <span className="truncate text-muted-foreground">{message.targets.join("、")}</span>
          </>}
        </div>
        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/60">
          {clock(message.created_at)}
        </span>
      </div>
      <div className="flex flex-wrap gap-2 text-[11px] text-muted-foreground">
        <span>{channels[message.kind] ?? message.kind}</span>
        {message.goal_ids?.map(id => <span key={id} className="font-mono">{id}</span>)}
        {message.reply_to && <span>回复 {message.reply_to}</span>}
      </div>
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
      {isPlainEvent(message.kind) ? <p className="whitespace-pre-wrap text-sm">{message.body}</p> :
        <MessageContent body={message.body} stoppedBy={message.external_id?.startsWith('stop:') ? message.source : undefined} className="whitespace-pre-wrap text-[11.5px] leading-relaxed text-muted-foreground" />}
    </article>
  );
}

function EventsPanel({ state }: { state: HarnessState }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const { messages, invalid, total } = useMemo(() => filterEvents(state, selected, input), [state, selected, input]);

  return (
    <div className="space-y-2 p-3">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>类别 · 可多选</span>
        <button type="button" className="text-primary disabled:text-muted-foreground" disabled={!selected.length && !input}
          onClick={() => { setSelected([]); setInput(""); }}>重置筛选</button>
      </div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="事件类别">
        {Object.entries({all: "全部", ...categories}).map(([kind, label]) => {
          const active = kind === "all" ? !selected.length : selected.includes(kind);
          return <button key={kind} type="button" aria-pressed={active}
            className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted aria-pressed:border-primary/50 aria-pressed:bg-primary/10 aria-pressed:text-primary"
            onClick={() => setSelected(kind === "all" ? [] : active ? selected.filter(item => item !== kind) : [...selected, kind])}>
            {label}
          </button>;
        })}
      </div>
      <label className="block space-y-1 text-xs text-muted-foreground">
        <span>对象 · 每行一个 @Agent 或 /goal G-0001</span>
        <textarea rows={2} className="block w-full resize-y rounded-md border border-border bg-background p-2 font-mono text-foreground focus:border-primary"
          value={input} onChange={event => setInput(event.target.value)} aria-invalid={!!invalid.length}
          placeholder={`@${state.participants[0] ?? "Agent"}\n/goal ${state.goals?.[0]?.id ?? "G-0001"}`} />
      </label>
      {invalid.length ? <p role="alert" className="text-xs text-amber-400">第 {invalid.join("、")} 行格式有误或对象不存在</p> :
        <p className="text-xs text-muted-foreground">已加载 {total} 条 · 匹配 {messages.length} 条</p>}
      {!invalid.length && !messages.length && (
        <EmptyHint icon={Inbox} title="暂无匹配事件" hint="可调整类别或对象筛选" />
      )}
      {messages.map((message) => (
        <MessageCard key={message.id} message={message} />
      ))}
    </div>
  );
}

function AgentsPanel({
  state,
  onReorder,
  onReceptionChange,
  onSelectAgent,
  onEditAgent,
}: {
  state: HarnessState;
  onReorder: (source: string, target: string) => void;
  onReceptionChange: (agent: string, blocked: boolean) => Promise<void>;
  onSelectAgent?: (agent: string) => void;
  onEditAgent?: (agent: string) => void;
}) {
  const colors = useContext(AgentColorsContext);
  const [pending, setPending] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const sourceIndex = state.agents.findIndex(member => member.agent === dragging);
  function finishDrag() {
    setDragging(null);
    setTarget(null);
  }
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
        拖动卡片调整显示顺序 · /add_agent @C · /remove_agent @C
      </p>
      {state.agents.map((agent, index) => {
        const running = agent.state === "running" || state.running.includes(agent.agent);
        return (
          <article
            key={agent.agent}
            {...agentTheme(agent.agent, colors)}
            draggable={state.agents.length > 1}
            onDragStart={event => {
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("application/x-teamharness-agent", agent.agent);
              setDragging(agent.agent);
            }}
            onDragOver={event => {
              if (!dragging) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setTarget(agent.agent);
            }}
            onDrop={event => {
              if (!dragging) return;
              event.preventDefault();
              onReorder(dragging, agent.agent);
              finishDrag();
            }}
            onDragEnd={finishDrag}
            className={cn("relative rounded-sm border-b border-border p-3 wrap-anywhere",
              dragging === agent.agent && "opacity-45",
              dragging && target === agent.agent && sourceIndex !== index &&
                (sourceIndex < index ? "shadow-[0_2px_var(--primary)]" : "shadow-[0_-2px_var(--primary)]"))}
          >
            <div className="flex items-center justify-between gap-2">
              {state.agents.length > 1 && <button type="button" aria-label={`调整 ${agent.agent} 显示顺序`}
                title="拖动排序，或按 ↑ ↓ 移动" aria-keyshortcuts="ArrowUp ArrowDown"
                className="relative z-10 -ml-1 cursor-grab rounded p-1 text-muted-foreground hover:bg-muted hover:text-primary active:cursor-grabbing"
                onKeyDown={event => {
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                  event.preventDefault();
                  const neighbor = state.agents[index + (event.key === "ArrowUp" ? -1 : 1)];
                  if (neighbor) onReorder(agent.agent, neighbor.agent);
                }}>
                <GripVertical className="size-4" />
              </button>}
              {onSelectAgent ? (
                <button type="button" aria-label={`查看 ${agent.agent} 在当前会话下的上下文`}
                  onClick={() => onSelectAgent(agent.agent)}
                  className="agent-identity min-w-0 cursor-pointer text-left text-[12.5px] font-semibold after:absolute after:inset-0 after:rounded-sm after:content-[''] hover:underline focus-visible:outline-none focus-visible:after:outline focus-visible:after:outline-primary">
                  {agent.agent}
                </button>
              ) : <span className="agent-identity min-w-0 text-[12.5px] font-semibold">{agent.agent}</span>}
              <div className="ml-auto"><StatusPill status={running ? "running" : agent.state} /></div>
            </div>
            <p className="mt-2 font-mono text-[10px] text-muted-foreground/70">
              chat {agent.chat_cursor} · inbox {agent.inbox_cursor}
            </p>
            <p className={cn("mt-1 text-[11px]", agent.blocked ? "text-amber-300" : "text-muted-foreground")}>
              {agent.blocked ? "已暂停活动 · 不接收消息" : "正在接收消息"}
            </p>
            <p className="mt-1 text-[10px] text-muted-foreground">
              自动压缩：{agent.compaction?.enabled ? "已启用" : "状态不可用"} · 检查点 {agent.compaction?.checkpoints ?? 0}
              {(agent.compaction?.last_auto_at ?? agent.compaction?.last_at) &&
                ` · ${new Date(agent.compaction.last_auto_at ?? agent.compaction.last_at!).toLocaleString()}`}
            </p>
            {agent.system_prompt_version && (
              <p className="mt-1 text-[10.5px] text-muted-foreground">
                系统提示词 v{agent.system_prompt_version.pinned ?? agent.system_prompt_version.latest}
                {agent.system_prompt_version.pinned == null ? "（下次运行绑定）" :
                  agent.system_prompt_version.pinned !== agent.system_prompt_version.latest &&
                  <span className="text-amber-300"> → v{agent.system_prompt_version.latest}（下次压缩更新）</span>}
              </p>
            )}
            <p className="mt-1 text-[10.5px] text-muted-foreground">
              {(() => {
                const usage = state.context_usage?.[agent.agent];
                const window = agent.context_budget?.window ?? usage?.window;
                const output = agent.context_budget?.max_output;
                if (!window) return "模型预算：暂不可用";
                const budget = `窗口 ${window.toLocaleString()} tokens${output ? ` · 单次输出上限 ${output.toLocaleString()} tokens` : ""}`;
                return usage?.tokens == null || usage.percent == null ? budget
                  : `${budget} · 最近输入 ${usage.tokens.toLocaleString()} tokens（${usage.percent < 0.1 ? "<0.1" : usage.percent.toFixed(1)}%）`;
              })()}
            </p>
            {onEditAgent && (
              <Button type="button" variant="outline" size="sm"
                className="relative z-10 mt-2 h-7 w-full text-[11px]"
                disabled={pending !== null}
                title="修改该成员在当前会话的工作规范、思考程度与可用工具"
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

type Question = NonNullable<HarnessState["questions"]>[number];

function QuestionCard({ item, onGoal }: {item: Question} & GoalActions) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [choice, setChoice] = useState<number | null>(null);
  const [custom, setCustom] = useState("");
  const [pending, setPending] = useState(false);
  const options = [...item.options, "让 Agent 自行判断"];
  const answer = choice === null ? custom.trim() : options[choice];
  const title = `${item.agent} · ${item.goal || "会话"} · ${item.id}`;
  if (item.answer) return (
    <details className="rounded-lg border p-3 text-sm wrap-anywhere">
      <summary className="cursor-pointer text-muted-foreground">{item.automatic ? "按策略处理" : "已答复"} · {title} · {item.question}</summary>
      <p className="my-2 whitespace-pre-wrap">{item.background}</p>
      <ol className="list-inside list-decimal text-muted-foreground">{item.options.map((option, index) =>
        <li key={index}>{option}</li>)}</ol>
      <p className="mt-2 whitespace-pre-wrap text-primary">{item.answer}</p>
    </details>
  );
  async function submit() {
    if (!answer || pending) return;
    setPending(true);
    try {
      if (await onGoal(`/goal answer ${item.id} ${JSON.stringify(answer)}`)) dialog.current?.close();
    } finally {
      setPending(false);
    }
  }
  return <>
    <button type="button" onClick={() => dialog.current?.showModal()}
      className="w-full space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3 text-left text-sm wrap-anywhere hover:border-primary">
      <span className="block text-xs text-primary">待处理 · {title}</span>
      <span className="block font-medium">{item.question}</span>
      <span className="line-clamp-2 text-xs text-muted-foreground">{item.background}</span>
    </button>
    <dialog ref={dialog} aria-label={item.question}
      className="fixed inset-0 m-auto max-h-[85dvh] w-[min(92vw,500px)] space-y-4 overflow-auto rounded-xl border bg-card p-5 text-sm text-foreground wrap-anywhere shadow-xl backdrop:bg-black/60">
      <p className="text-xs text-primary">{title}</p>
      <p className="text-xs text-muted-foreground">答复只发送给 {item.agent}，不会发布到主对话。</p>
      <p className="whitespace-pre-wrap text-muted-foreground">{item.background}</p>
      <h3 className="whitespace-pre-wrap text-base font-semibold">{item.question}</h3>
      {options.map((option, index) => <label key={index} className="flex cursor-pointer items-start gap-2 rounded-md border p-3 has-checked:border-primary">
        <input className="mt-1" type="radio" name={item.id} checked={choice === index} onChange={() => setChoice(index)} />
        {option}
      </label>)}
      <textarea className="w-full rounded-md border p-3" aria-label="自由回复" placeholder="或输入其他回复…" value={custom}
        onFocus={() => setChoice(null)} onChange={event => {setCustom(event.target.value); setChoice(null);}} />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={() => dialog.current?.close()}>取消</Button>
        <Button disabled={!answer || pending} onClick={submit}>确认答复</Button>
      </div>
    </dialog>
  </>;
}

export function WorkTrace({
  onGoal,
  onReorder,
  state,
  onReceptionChange,
  onEditAgent,
  onSelectAgent,
  onClose,
}: {
  state: HarnessState;
  onReceptionChange: (agent: string, blocked: boolean) => Promise<void>;
  onEditAgent?: (agent: string) => void;
  onSelectAgent?: (agent: string) => void;
  onGoal: GoalActions["onGoal"];
  onReorder: (source: string, target: string) => void;
  onClose: () => void;
}) {
  const unanswered = state.questions?.filter(item => !item.answer).length ?? 0;
  const tabStyle = "gap-1 px-1 text-sm font-semibold text-foreground/80 dark:text-foreground/80 data-active:ring-1 data-active:ring-primary/40 data-active:text-primary dark:data-active:text-primary";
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
      <Tabs defaultValue="goals" className="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList className="mx-2 my-2 w-auto shrink-0 gap-1 border border-border group-data-horizontal/tabs:h-11">
          <TabsTrigger value="goals" className={tabStyle}>
            目标
            <span className="text-xs tabular-nums text-muted-foreground">{state.goals?.length ?? 0}</span>
          </TabsTrigger>
          <TabsTrigger value="questions" className={cn(tabStyle, unanswered > 0 &&
            "bg-amber-500/15 text-amber-900 dark:text-amber-300 data-active:bg-amber-500/20 dark:data-active:bg-amber-500/20 data-active:ring-amber-500")}>
            问题
            {unanswered > 0 && <span aria-live="polite" className="relative inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-amber-400 px-1 text-xs font-bold tabular-nums text-amber-950">
              <span aria-hidden="true" className="absolute -inset-0.5 rounded-full ring-2 ring-amber-500/60 motion-safe:animate-pulse" />
              {unanswered}<span className="sr-only"> 个待处理问题</span>
            </span>}
          </TabsTrigger>
          <TabsTrigger value="messages" className={tabStyle}>
            事件流
          </TabsTrigger>
          <TabsTrigger value="agents" className={tabStyle}>
            Agents
          </TabsTrigger>
        </TabsList>
        <TabsContent value="goals" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <GoalPanel state={state} onGoal={onGoal} />
          </ScrollArea>
        </TabsContent>
        <TabsContent value="questions" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <div className="space-y-3 p-3">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={!!state.questions_disabled}
                  onChange={() => void onGoal(`/goal questions ${state.questions_disabled ? "on" : "off"}`)} />
                禁止本会话提问
              </label>
              <p className="text-xs text-muted-foreground">禁止后，待处理问题也将交由 Agent 自行判断。</p>
              {!state.questions?.length && <EmptyHint icon={CircleHelp} title="暂无问题" hint="需要你确认的事项会显示在这里" />}
              {state.questions?.slice().sort((first, second) => Number(!!first.answer) - Number(!!second.answer))
                .map(item => <QuestionCard key={item.id} item={item} onGoal={onGoal} />)}
            </div>
          </ScrollArea>
        </TabsContent>
        <TabsContent value="messages" keepMounted className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <EventsPanel state={state} />
          </ScrollArea>
        </TabsContent>
        <TabsContent value="agents" className="min-h-0 flex-1">
          <ScrollArea className="h-full">
            <AgentsPanel state={state} onReorder={onReorder} onReceptionChange={onReceptionChange} onEditAgent={onEditAgent} onSelectAgent={onSelectAgent} />
          </ScrollArea>
        </TabsContent>
      </Tabs>
    </aside>
  );
}
