"use client";

import {useRef, useState} from "react";
import {CircleHelp, PanelLeftClose, PanelLeftOpen, Trash2} from "lucide-react";
import {cn} from "@/lib/utils";
import {conversations, type ConversationCatalog, type Conversation} from "@/lib/harness-api";
import {Button} from "@/components/ui/button";

export function DeleteConversation({session, onDeleted, disabled, compact}: {
  compact?: boolean;
  session: Conversation; onDeleted: (id: string) => void; disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (session.id === "default") return null;
  async function remove() {
    if (busy || !window.confirm(`删除会话“${session.title}”？\n将停止该会话的工作并从列表移除。工作区文件和审计记录保留，已执行的操作不会撤销。`)) return;
    setBusy(true);
    setError("");
    try {
      await conversations.remove(session.id);
      onDeleted(session.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setBusy(false); }
  }
  return <>
    <Button type="button" size={compact ? "icon-sm" : "sm"} variant={compact ? "ghost" : "destructive"} disabled={busy || disabled}
      aria-label={compact ? `删除会话：${session.title}` : undefined} title={compact ? "删除会话" : undefined}
      className={compact ? "shrink-0 text-muted-foreground hover:bg-rose-500/10 hover:text-rose-500" : undefined}
      onClick={() => void remove()}>{compact ? <Trash2 className="size-3.5" /> : busy ? "正在删除…" : "删除会话"}</Button>
    {error && <p role="alert" className="w-full text-sm text-rose-400">{error}</p>}
  </>;
}

export function ConversationDrawer({sessions, current, onSelect, onDeleted, activity}: {
  activity: ConversationCatalog["activity"];
  sessions: Conversation[];
  current: string;
  onSelect: (session: Conversation) => void;
  onDeleted: (id: string) => void;
}) {
  const [open, setOpen] = useState(() => {
    if (typeof window === "undefined" || !window.matchMedia("(min-width: 1280px)").matches) return false;
    try { return localStorage.getItem("teamharness:session-drawer") !== "closed"; }
    catch { return true; }
  });
  const widthKey = "teamharness:session-drawer-width";
  const [width, setWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(widthKey));
      if (saved >= 200 && saved <= 480) return saved;
    } catch { return 240; }
    return 240;
  });
  function resize(next: number, save = false) {
    const value = Math.round(Math.max(200, Math.min(480, window.innerWidth * 0.85, next)));
    setWidth(value);
    if (save) {
      try { localStorage.setItem(widthKey, String(value)); }
      catch { return; }
    }
  }
  function toggle(next: boolean) {
    setOpen(next);
    if (window.matchMedia("(min-width: 1280px)").matches) {
      try { localStorage.setItem("teamharness:session-drawer", next ? "open" : "closed"); }
      catch { return; }
    }
  }
  const label = open ? "收起会话列表" : "展开会话列表";
  return <div className={cn("relative z-50 shrink-0 w-10", open && "xl:w-[var(--drawer-width)]")}
    style={{"--drawer-width": `${width}px`} as React.CSSProperties}
    onKeyDown={event => { if (event.key === "Escape") toggle(false); }}>
    {open && <button type="button" aria-label="关闭会话抽屉" className="fixed inset-0 bg-black/50 xl:hidden" onClick={() => toggle(false)} />}
    <aside aria-label="会话抽屉" className={cn("absolute inset-y-0 left-0 flex flex-col border-r border-border bg-card",
      open ? "w-[min(85vw,var(--drawer-width))] shadow-xl xl:shadow-none" : "w-10")}>
      {open && <div role="separator" aria-label="调整会话列表宽度" aria-orientation="vertical"
        tabIndex={0} aria-valuenow={width} aria-valuemin={200} aria-valuemax={480}
        className="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize touch-none select-none hover:bg-primary/30 focus-visible:bg-primary/30 active:bg-primary/40"
        onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={event => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX);
        }}
        onLostPointerCapture={() => resize(width, true)}
        onDoubleClick={() => resize(240, true)}
        onKeyDown={event => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            resize(width + (event.key === "ArrowLeft" ? -20 : 20), true);
          }
        }} />}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-1">
        <Button type="button" variant="ghost" size="icon-sm" title={label} aria-label={label} aria-expanded={open}
          onClick={() => toggle(!open)}>{open ? <PanelLeftClose /> : <PanelLeftOpen />}</Button>
        {open && <><h2 className="text-sm font-semibold">会话</h2><span className="rounded-full bg-muted px-2 text-xs text-muted-foreground">{sessions.length}</span></>}
      </div>
      {open && <nav aria-label="切换会话" className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
        {sessions.map(session => {
          const counts = activity?.[session.id];
          const running = Boolean(counts?.running);
          const background = counts?.pending_async_tools ?? 0;
          const backgroundOnly = !running && !counts?.offline && background > 0;
          const status = !counts ? "状态未知" : counts.offline ? "宿主离线" : running ? "运行中" : backgroundOnly ? "后台运行中" : "全部空闲";
          return <div key={session.id} className={cn("flex flex-wrap items-center rounded-lg border pr-1 transition-colors hover:brightness-110",
            !counts ? "border-border bg-muted/40 text-muted-foreground" : running
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 shadow-[inset_3px_0_0_var(--color-emerald-500)] dark:text-emerald-300"
              : backgroundOnly ? "border-orange-500/40 bg-orange-500/10 text-orange-800 dark:text-orange-300"
                : "border-rose-500/25 bg-rose-500/10 text-rose-800 dark:text-rose-300",
            session.id === current && "ring-2 ring-inset ring-foreground/50")}>
          <button type="button" aria-current={session.id === current ? "page" : undefined} title={session.title}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2.5 py-3 text-left text-sm aria-current:font-semibold"
            onClick={() => {
              onSelect(session);
              if (!window.matchMedia("(min-width: 1280px)").matches) toggle(false);
            }}>
            <span className="relative mx-1 size-2 shrink-0">
              {running && <span className="absolute inset-0 rounded-full bg-emerald-400 motion-safe:animate-ping" />}
              <span className={cn("absolute inset-0 rounded-full", !counts ? "bg-muted-foreground" : running ? "bg-emerald-500"
                : backgroundOnly ? "bg-orange-500" : "bg-rose-500")} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{session.title}</span>
              <span className="mt-1 flex items-center gap-2 text-[11px] tabular-nums">
                <span title={counts?.offline ? "会话宿主已退出，请核对未完成任务" : "运行中的 Agent / 全部 Agent"}>{status}{counts && ` · ${counts.running}/${counts.total}`}</span>
                {background > 0 && !counts?.offline && <span className="shrink-0" title="待返回的异步工具">{background} 个后台</span>}
                {counts && <span title="待处理问题" aria-label={`${counts.unanswered} 个待处理问题`}
                  className={cn("inline-flex items-center gap-1 rounded-full px-1.5 font-semibold", counts.unanswered
                    ? "bg-yellow-300 text-yellow-950" : "text-muted-foreground")}><CircleHelp className="size-3" />{counts.unanswered}</span>}
              </span>
            </span>
          </button>
          <DeleteConversation compact session={session} onDeleted={onDeleted} />
        </div>;})}
      </nav>}
    </aside>
  </div>;
}

export function ConversationManager({catalog, onChanged, onSelect, onDeleted}: {
  onDeleted: (id: string) => void;
  catalog: ConversationCatalog | null;
  onChanged: (catalog: ConversationCatalog) => void;
  onSelect: (session: Conversation) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [titles, setTitles] = useState<Record<string, string>>({});
  const rename = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await conversations.rename(id, titles[id] ?? catalog?.sessions.find(session => session.id === id)?.title ?? "");
      onChanged(await conversations.list());
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return <>
    <Button type="button" size="sm" variant="outline" disabled={!catalog}
      onClick={() => { setError(""); setTitles({}); dialog.current?.showModal(); }}>管理会话</Button>
    <dialog ref={dialog} aria-label="会话列表管理"
      className="settings-dialog">
      <div className="settings-dialog-header">
        <h2>会话管理 <span className="ml-1 rounded-full bg-primary/10 px-2.5 py-1 align-middle text-xs font-medium text-primary">{catalog?.sessions.length ?? 0}</span></h2>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => dialog.current?.close()}>关闭</Button>
      </div>
      <p className="text-xs text-muted-foreground">无需打开会话即可重命名或删除。删除保留审计记录，不等于擦除磁盘文件。</p>
      <div className="space-y-3">
      {catalog?.sessions.map(session => <div key={session.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-background/50 p-3 transition-colors focus-within:border-primary/40 sm:p-4">
        <input aria-label={`${session.title} 名称`} value={titles[session.id] ?? session.title}
          disabled={busy || session.id === "default"} onChange={event => setTitles({...titles, [session.id]: event.target.value})}
          className="w-full min-w-0 border border-border bg-card px-3 py-2 font-medium disabled:border-transparent disabled:bg-transparent sm:flex-1" />
        <Button type="button" size="sm" disabled={busy} onClick={() => {onSelect(session); dialog.current?.close();}}>打开</Button>
        <Button type="button" size="sm" variant="outline" disabled={busy || session.id === "default"}
          onClick={() => void rename(session.id)}>重命名</Button>
        <DeleteConversation session={session} disabled={busy} onDeleted={onDeleted} />
      </div>)}
      </div>
      {error && <p role="alert" className="text-rose-300">{error}</p>}
    </dialog>
  </>;
}
