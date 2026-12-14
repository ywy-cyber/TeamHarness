"use client";

import {useRef, useState} from "react";
import {conversations, type ConversationCatalog, type Conversation} from "@/lib/harness-api";
import {Button} from "@/components/ui/button";

export function ConversationManager({catalog, onChanged, onSelect}: {
  catalog: ConversationCatalog | null;
  onChanged: (catalog: ConversationCatalog) => void;
  onSelect: (session: Conversation) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const operate = async (id: string, remove: boolean) => {
    if (busy) return;
    if (remove && confirmId !== id) return;
    setBusy(true);
    setError("");
    try {
      if (remove) await conversations.remove(id);
      else await conversations.rename(id, titles[id] ?? catalog?.sessions.find(session => session.id === id)?.title ?? "");
      onChanged(await conversations.list());
      setConfirmId(null);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return <>
    <Button type="button" size="sm" variant="outline" disabled={!catalog}
      onClick={() => { setError(""); setTitles({}); dialog.current?.showModal(); }}>管理会话</Button>
    <dialog ref={dialog} aria-label="会话列表管理"
      className="fixed inset-0 m-auto max-h-[96dvh] w-[min(96vw,100rem)] space-y-3 overflow-auto border border-border bg-card p-4 text-foreground backdrop:bg-black/65">
      <div className="flex justify-between"><h2>会话管理</h2><Button type="button" disabled={busy} onClick={() => dialog.current?.close()}>关闭</Button></div>
      <p className="text-xs text-muted-foreground">无需打开会话即可重命名或删除。删除保留审计记录，不等于擦除磁盘文件。</p>
      {catalog?.sessions.map(session => <div key={session.id} className="flex flex-wrap items-center gap-2 border border-border p-2">
        <input aria-label={`${session.title} 名称`} value={titles[session.id] ?? session.title}
          disabled={busy || session.id === "default"} onChange={event => setTitles({...titles, [session.id]: event.target.value})}
          className="min-w-0 flex-1 border border-border bg-background p-1" />
        <Button type="button" size="sm" disabled={busy} onClick={() => {onSelect(session); dialog.current?.close();}}>打开</Button>
        <Button type="button" size="sm" disabled={busy || session.id === "default"}
          onClick={() => void operate(session.id, false)}>重命名</Button>
        <Button type="button" size="sm" disabled={busy || session.id === "default"}
          onClick={() => setConfirmId(session.id)}>删除</Button>
        {confirmId === session.id && <div role="alert" className="w-full space-x-2 text-sm">
          <p>确认删除“{session.title}”？将禁止继续访问，保留审计记录；有未完成工作时拒绝删除。</p>
          <Button disabled={busy} onClick={() => void operate(session.id, true)}>确认删除</Button>
          <Button disabled={busy} onClick={() => setConfirmId(null)}>取消</Button>
        </div>}
      </div>)}
      {error && <p role="alert">{error}</p>}
    </dialog>
  </>;
}
