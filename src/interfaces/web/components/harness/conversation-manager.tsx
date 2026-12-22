"use client";

import {useRef, useState} from "react";
import {conversations, type ConversationCatalog, type Conversation} from "@/lib/harness-api";
import {Button} from "@/components/ui/button";

export function DeleteConversation({session, onDeleted, disabled}: {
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
    <Button type="button" size="sm" variant="destructive" disabled={busy || disabled}
      onClick={() => void remove()}>{busy ? "正在删除…" : "删除会话"}</Button>
    {error && <p role="alert" className="w-full text-sm text-rose-400">{error}</p>}
  </>;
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
