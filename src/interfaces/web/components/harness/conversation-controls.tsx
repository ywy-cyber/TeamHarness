"use client";

import { useRef, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import {ConversationManager} from "./conversation-manager";
import { modeLabel } from "./session-permission";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  agentModelLabel,
  conversations,
  mergeAgentIds,
  type AgentVersion,
  type Conversation,
  type ConversationCatalog,
} from "@/lib/harness-api";

/** 工作区必须是本机绝对路径（以 `/` 开头）；返回空串表示合法，否则返回给用户看的原因。 */
function workspaceProblem(raw: string) {
  const value = raw.trim();
  // 留空表示「不额外绑定工作区」，由后端用默认工作区（现役后端不接受该字段）。
  if (!value) return "";
  if (!value.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(value)) return "须为本机绝对路径";
  if (value.includes("\u0000")) return "路径含非法字符";
  return "";
}

/** 后端给了默认工作区就用它；没有就先用当前会话绑定的工作区，再没有就留空要求必填。 */
function defaultWorkspace(catalog: ConversationCatalog | null, current: Conversation) {
  const fromCatalog = catalog?.default_workspace ?? catalog?.workspace ?? catalog?.project_root;
  if (typeof fromCatalog === "string" && fromCatalog.trim()) return fromCatalog.trim();
  if (typeof current.workspace === "string" && current.workspace.trim()) return current.workspace.trim();
  return "";
}

export function ConversationControls({ catalog, current, onSelect, onCreated, onChanged, onDeleted, libraryVersions = [] }: {
  onDeleted: (id: string) => void;
  catalog: ConversationCatalog | null;
  onChanged: (catalog: ConversationCatalog) => void;
  current: Conversation;
  onSelect: (session: Conversation) => void;
  onCreated: (session: Conversation) => void;
  /** Agent 版本库记录（canonical 优先）；成员只能来自这里。 */
  libraryVersions?: AgentVersion[];
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [agents, setAgents] = useState<string[]>([]);
  const [workspace, setWorkspace] = useState("");
  const [permissionMode, setPermissionMode] = useState("read-only");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const workspaceIssue = workspaceProblem(workspace);
  const modes = catalog?.available_modes ?? [];
  const selectedMode = modes.find(option => option.mode === permissionMode);
  const permitted = selectedMode?.available === true;
  const presetIds = catalog?.presets.map((preset) => preset.id) ?? [];
  // 只保留库内独有的 id；每个 id 取版本号最大的一条用于展示模型。
  const libraryOnly = mergeAgentIds([], libraryVersions.map((version) => version.id))
    .filter((id) => !presetIds.includes(id))
    .map((id) => ({
      id,
      latest: [...libraryVersions]
        .filter((version) => version.id === id)
        .sort((left, right) => right.version - left.version)[0],
    }));

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !title.trim() || !agents.length || workspaceIssue || !permitted) return;
    setPending(true);
    setError("");
    try {
      const {session} = await conversations.create(title.trim(), agents, workspace.trim(), permissionMode);
      dialog.current?.close();
      onCreated(session);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex min-w-0 items-center gap-1">
      <ConversationManager catalog={catalog} onChanged={onChanged} onSelect={onSelect} onDeleted={onDeleted} />
      <select
        aria-label="切换会话"
        value={current.id}
        disabled={!catalog}
        className="h-7 w-24 truncate rounded-sm border border-border bg-background px-1 text-[11px] sm:w-40"
        onChange={(event) => {
          const next = catalog?.sessions.find((session) => session.id === event.target.value);
          if (next) onSelect(next);
        }}
      >
        {(catalog?.sessions ?? [current]).map((session) => (
          <option value={session.id} key={session.id}>{session.title}</option>
        ))}
      </select>
      <Button type="button" variant="outline" size="icon-sm" aria-label="新建会话" title="新建会话"
        disabled={!catalog || (!catalog.presets.length && !libraryOnly.length)}
        onClick={() => {
          setTitle("");
          setAgents([]);
          setWorkspace(defaultWorkspace(catalog, current));
          setPermissionMode("read-only");
          setError("");
          dialog.current?.showModal();
        }}>
        <Plus className="size-3.5" />
      </Button>
      <dialog ref={dialog} aria-labelledby="create-conversation-title"
        onCancel={(event) => { if (pending) event.preventDefault(); }}
        className="settings-dialog max-w-xl">
        <form className="space-y-4" onSubmit={(event) => void create(event)}>
          <h2 id="create-conversation-title" className="settings-dialog-header">新建会话</h2>
          <label className="block space-y-2 font-medium">
            <span>会话名称</span>
            <Input required maxLength={80} value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <div className="space-y-1.5">
            <label className="block space-y-2 font-medium">
              <span>工作区</span>
              <Input value={workspace} placeholder="/Users/you/Documents/TeamHarness"
                autoComplete="off" spellCheck={false} aria-invalid={workspaceIssue ? true : undefined}
                aria-describedby="create-conversation-workspace-hint"
                onChange={(event) => setWorkspace(event.target.value)} />
            </label>
            <p id="create-conversation-workspace-hint" className="text-[11px] text-muted-foreground">
              留空使用服务端预设工作区。不支持的工作区绑定将拒绝创建，不会忽略设置。
            </p>
            {workspaceIssue && (
              <p role="alert" className="text-[11px] text-rose-300">工作区：{workspaceIssue}</p>
            )}
          </div>
          <label className="block font-medium">会话权限
            <select aria-label="新会话权限" aria-describedby="create-mode-hint" value={permissionMode} onChange={event => setPermissionMode(event.target.value)}
              className="mt-2 block w-full border border-border bg-background p-2 font-normal">
              {modes.map(option => <option key={option.mode} value={option.mode} disabled={!option.available}>
                {modeLabel(option.mode)}{option.available ? "" : "（不可用）"}
              </option>)}
            </select>
          </label>
          <div id="create-mode-hint" className="space-y-1 text-xs leading-5 text-muted-foreground wrap-anywhere">
            {!selectedMode && <p role="alert">无法确认可用权限，请刷新后重试。</p>}
            {permitted && <p>{selectedMode.reason}</p>}
            {modes.filter(option => !option.available).map(option => <p key={option.mode} className="text-amber-200">
              {modeLabel(option.mode)}不可用：{option.reason ?? "服务未授权此档位"}
            </p>)}
          </div>
          <fieldset className="min-w-0 space-y-2 [&>label]:rounded-xl [&>label]:bg-background/50 [&>label:has(:checked)]:border-primary/50 [&>label:has(:checked)]:bg-primary/5">
            <legend className="mb-2 font-semibold">Agent <span className="text-xs font-normal text-muted-foreground">至少一名 · 已选 {agents.length} 名</span></legend>
            {catalog?.presets.map((preset) => (
              <label key={preset.id}
                className="flex cursor-pointer items-start gap-2 border border-border px-2.5 py-2 text-xs">
                <input type="checkbox" className="mt-0.5 accent-primary" checked={agents.includes(preset.id)}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setAgents((selected) => checked ? [...selected, preset.id] : selected.filter((id) => id !== preset.id));
                  }} />
                <span className="min-w-0 wrap-anywhere">
                  <span className="font-semibold">{preset.id}</span>
                  <span className="ml-2 text-muted-foreground">{preset.profile} / {preset.model}</span>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">
                    {preset.network ? "配置允许联网" : "离线"} · {preset.tools.length ? preset.tools.join("、") : "无工具"}
                  </span>
                </span>
              </label>
            ))}
            {libraryOnly.map(({id, latest}) => (
              <label key={`library-${id}`}
                className="flex cursor-pointer items-start gap-2 border border-border px-2.5 py-2 text-xs">
                <input type="checkbox" className="mt-0.5 accent-primary" checked={agents.includes(id)}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setAgents((selected) => checked ? [...selected, id] : selected.filter((entry) => entry !== id));
                  }} />
                <span className="min-w-0 wrap-anywhere">
                  <span className="font-semibold">{id}</span>
                  <span className="ml-2 text-muted-foreground">库内 Agent · {agentModelLabel(latest)}</span>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">
                    {latest?.model
                      ? "模型与凭据引用来自 Agent 版本的 canonical 记录"
                      : latest?.profile ? "记录只有 profile，没有 model 字段" : "该版本没有可用的模型配置"}
                  </span>
                </span>
              </label>
            ))}
            {!presetIds.length && !libraryOnly.length && (
              <p className="text-xs text-muted-foreground">暂无可选 Agent。</p>
            )}
          </fieldset>
          {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={pending}
              onClick={() => dialog.current?.close()}>取消</Button>
            <Button type="submit" size="sm"
              title={workspaceIssue ? `工作区：${workspaceIssue}` : undefined}
              disabled={pending || !title.trim() || !agents.length || Boolean(workspaceIssue) || !permitted}>
              {pending ? "创建中…" : "创建会话"}
            </Button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
