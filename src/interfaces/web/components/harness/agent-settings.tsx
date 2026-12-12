"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Settings2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { MemberToolsPanel } from "@/components/harness/member-tools";
import { conversationApi, type MemberRole, type MemberRolePatch } from "@/lib/harness-api";

/** 会话层不再绑定 Agent 版本；提示词文件由后端在 .teamharness/workspace-prompts/ 下维护。 */
const PROMPT_DIR = ".teamharness/workspace-prompts";

export function AgentSettingsControl({sessionId, participants, request, onOpen, onClose}: {
  sessionId: string;
  participants?: string[];
  request: {agent?: string} | null;
  onOpen: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    if (request && element && !element.open) element.showModal();
  }, [request]);

  function close() {
    dialog.current?.close();
  }

  return (
    <>
      <Button type="button" variant="outline" size="icon-sm" aria-label="成员设置" title="成员设置"
        disabled={!participants?.length} onClick={onOpen}>
        <Settings2 className="size-3.5" aria-hidden="true" />
      </Button>
      <dialog ref={dialog} aria-labelledby="agent-settings-title" onClose={onClose}
        onCancel={(event) => { if (saving) event.preventDefault(); }}
        className="fixed inset-0 m-auto max-h-[85dvh] w-[min(92vw,34rem)] overflow-auto border border-border bg-card p-5 text-foreground backdrop:bg-black/65">
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 id="agent-settings-title" className="text-sm font-semibold">会话成员设置</h2>
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={close}>关闭</Button>
        </div>
        {request && (participants?.length ? (
          <AgentSelection sessionId={sessionId} participants={participants}
            initialAgent={request.agent} saving={saving} onSaving={setSaving} />
        ) : <p role="status" className="text-xs text-muted-foreground">会话暂无成员。</p>)}
      </dialog>
    </>
  );
}

function AgentSelection({sessionId, participants, initialAgent, saving, onSaving}: {
  sessionId: string; participants: string[]; initialAgent?: string;
  saving: boolean; onSaving: (saving: boolean) => void;
}) {
  const [selected, setSelected] = useState(initialAgent ?? "");
  const agent = participants.includes(selected) ? selected : "";
  return (
    <>
      <label className="mb-4 flex items-center gap-3 text-xs">
        <span>当前成员</span>
        <select value={agent} disabled={saving}
          className="min-w-0 flex-1 rounded-sm border border-border bg-background px-2 py-1.5"
          onChange={(event) => setSelected(event.target.value)}>
          <option value="">请选择成员</option>
          {participants.map((member) => <option key={member} value={member}>{member}</option>)}
        </select>
      </label>
      {agent && <AgentSettingsEditor key={JSON.stringify([sessionId, agent])}
        agent={agent} sessionId={sessionId} onSaving={onSaving} />}
    </>
  );
}

function AgentSettingsEditor({agent, sessionId, onSaving}: {
  agent: string;
  sessionId: string;
  onSaving: (saving: boolean) => void;
}) {
  const [toolRevision, setToolRevision] = useState(0);
  return <>
    <AgentRoleEditor agent={agent} sessionId={sessionId} onSaving={onSaving}
      onSaved={() => setToolRevision((previous) => previous + 1)} />
    <MemberToolsPanel key={toolRevision} agent={agent} sessionId={sessionId} />
  </>;
}

function AgentRoleEditor({agent, sessionId, onSaving, onSaved}: {
  agent: string;
  sessionId: string;
  onSaving: (saving: boolean) => void;
  onSaved: () => void;
}) {
  const api = useMemo(() => conversationApi(sessionId), [sessionId]);
  const [settings, setSettings] = useState<MemberRole | null>(null);
  const [patch, setPatch] = useState<MemberRolePatch>({});
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const dirty = Object.keys(patch).length > 0;

  useEffect(() => {
    const request = new AbortController();
    void api.memberRole(agent, request.signal).then((result) => {
      if (!request.signal.aborted) setSettings(result);
    }).catch((reason: unknown) => {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => request.abort();
  }, [agent, api, reload]);

  function change(update: MemberRolePatch) {
    setPatch((draft) => ({...draft, ...update}));
    setSaved(false);
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dirty || saving) return;
    setSaving(true);
    onSaving(true);
    setError("");
    try {
      setSettings(await api.updateMemberRole(agent, patch));
      setPatch({});
      setSaved(true);
      onSaved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
      onSaving(false);
    }
  }

  if (!settings) return error ? (
    <div className="space-y-2">
      <p role="alert" className="text-xs text-rose-300">{error}</p>
      <Button type="button" variant="outline" size="sm" onClick={() => {
        setError("");
        setReload((attempt) => attempt + 1);
      }}>重新加载</Button>
    </div>
  ) : <p role="status" className="text-xs text-muted-foreground">正在加载成员设置…</p>;

  const workspacePrompt = patch.workspace_prompt === undefined ? settings.workspace_prompt : patch.workspace_prompt;

  return (
    <form className="space-y-4" onSubmit={(event) => void save(event)} aria-busy={saving}>
      <div className="space-y-2 text-xs">
        <label className="block space-y-2">
          <span className="font-semibold">Workspace prompt 文件</span>
          <input value={workspacePrompt ?? ""} disabled
            placeholder={`${PROMPT_DIR}/${agent}.md`}
            className="w-full rounded-sm border border-border bg-background p-2" />
        </label>
        <p className="text-muted-foreground">{settings.workspace_prompt_available
          ? "当前页面仅支持清除已有指定。" : "工作区文件功能暂不可用；已有指定不会被读取或发送。"}</p>
        {workspacePrompt !== null && <Button type="button" size="sm" variant="outline" disabled={saving}
          onClick={() => change({workspace_prompt: null})}>清除旧指定</Button>}
      </div>
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      <div className="flex items-center justify-end gap-3">
        <span role="status" className="text-xs text-muted-foreground">
          {saved ? "已保存" : dirty ? "有未保存的修改" : ""}
        </span>
        <Button type="submit" size="sm" disabled={saving || !dirty}>{saving ? "保存中…" : "保存设置"}</Button>
      </div>
    </form>
  );
}
