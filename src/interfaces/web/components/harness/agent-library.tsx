"use client";

import { agentTheme } from "@/lib/agent-theme";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Bot } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  agentLibrary,
  agentModelLabel,
  type AgentLibrary,
  type AgentVersion,
} from "@/lib/harness-api";

const fieldClass = "w-full rounded-sm border border-border bg-background p-2";
const emptyDraft = {id: "", profile: "", prompt: ""};

/** 新契约 `personal_prompt`，旧契约 `prompt`；都没有时返回 null。 */
function personalPrompt(version: AgentVersion) {
  return version.personal_prompt ?? version.prompt ?? null;
}

function versionTime(createdAt: number | null | undefined) {
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || createdAt <= 0) return "时间未知";
  // 兼容秒与毫秒两种时间戳；无法判断时按秒处理。
  return new Date(createdAt > 1e12 ? createdAt : createdAt * 1000)
    .toLocaleString("zh-CN", {month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"});
}

function promptSummary(version: AgentVersion) {
  const prompt = personalPrompt(version);
  if (!prompt) return "（无 personal prompt）";
  const text = prompt.replace(/\s+/g, " ").trim();
  return text.length > 100 ? `${text.slice(0, 100)}…` : text;
}

/** 列表来源只有 Agent 库：按 id 聚合版本，配置预设不再参与展示。 */
function buildRows(versions: AgentVersion[]) {
  const byId = new Map<string, AgentVersion[]>();
  for (const version of versions) {
    const list = byId.get(version.id) ?? [];
    list.push(version);
    byId.set(version.id, list);
  }
  return [...byId.keys()].sort((left, right) => left.localeCompare(right)).map((id) => ({
    id,
    versions: [...(byId.get(id) ?? [])].sort((left, right) => right.version - left.version),
  }));
}

export function AgentLibraryControl() {
  const [open, setOpen] = useState(false);
  return <>
    <Button type="button" size="sm" variant="outline" title="全局 Agents 管理（作用于整个 Harness）"
      onClick={() => setOpen(true)} className="gap-1.5">
      <Bot className="size-3.5" aria-hidden="true" />
      Agents 管理
    </Button>
    {open && <AgentLibraryDialog onClose={() => setOpen(false)} />}
  </>;
}

function AgentLibraryDialog({onClose}: {onClose: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [library, setLibrary] = useState<AgentLibrary | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState(emptyDraft);
  const [hint, setHint] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [retry, setRetry] = useState(0);
  const canSave = library?.profiles.includes(draft.profile) && /^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,32}$/.test(draft.id.trim()) &&
    draft.prompt.trim().length > 0 && draft.prompt.length <= 10_000;

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void agentLibrary.list(controller.signal).then((result) => {
      if (!controller.signal.aborted) setLibrary(result);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(String(reason));
    });
    return () => controller.abort();
  }, [retry]);

  function loadVersion(version: AgentVersion, action: "draft" | "save") {
    setDraft({
      id: version.id,
      profile: version.profile ?? "",
      prompt: personalPrompt(version) ?? "",
    });
    setFormOpen(true);
    setSaved("");
    setError("");
    setHint(action === "save"
      ? "已载入该历史版本；确认无误后点「保存」。"
      : "已载入该历史版本，可修改后保存。");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!library || !canSave || busy) return;
    setBusy(true);
    setError("");
    setSaved("");
    try {
      const version = await agentLibrary.create({...draft, id: draft.id.trim()});
      setLibrary({...library, versions: [version, ...library.versions.filter(
        (entry) => entry.id !== version.id || entry.version !== version.version)]});
      setSaved(`已保存 ${version.id} · v${version.version}`);
      setHint("");
      // 通知外层（@ 补全、新建会话候选）重新拉取 Agent 库。
      window.dispatchEvent(new Event("harness:agent-library-changed"));
    } catch (reason) {
      setError(`保存结果未确认；重新打开版本库核对后再试。 ${String(reason)}`);
      setLibrary(null);
    } finally {
      setBusy(false);
    }
  }

  const rows = buildRows(library?.versions ?? []);

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="agent-library-title"
      onCancel={(event) => { if (busy) event.preventDefault(); }}
      className="fixed inset-0 m-auto max-h-[85dvh] w-[min(92vw,36rem)] space-y-4 overflow-auto border border-border bg-card p-5 text-foreground backdrop:bg-black/65">
      <div className="flex items-center justify-between">
        <h2 id="agent-library-title" className="text-sm font-semibold">Agents 管理（全局）</h2>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => dialog.current?.close()}>关闭</Button>
      </div>
      <p className="text-xs text-muted-foreground">作用于整个 Harness 的 Agent 版本库，与当前会话无关。保存会创建新版本，已绑定会话不会自动升级。</p>
      {library ? (
        <div className="space-y-3 text-xs">
          <section aria-label="现有 Agents" className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">现有 Agents</h3>
              <span className="text-muted-foreground">
                {rows.length} 个 Agent · {library.versions.length} 个版本
              </span>
            </div>
            {!rows.length && (
              <p className="text-muted-foreground">
                还没有 Agent。点「+ 新建 Agent」创建第一个；会话成员只能从这里已建的 Agent 中选择，库外名字会被拒绝
              </p>
            )}
            <ul className="space-y-2">
              {rows.map((row) => {
                const latestTools = row.versions[0]?.tools;
                const model = agentModelLabel(row.versions[0]);
                const open = expanded === row.id;
                return (
                  <li key={row.id} {...agentTheme(row.id)} className="rounded-sm border border-border">
                    <button type="button" aria-expanded={open} disabled={busy}
                      onClick={() => setExpanded(open ? null : row.id)}
                      className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 p-2 text-left hover:bg-white/[0.03]">
                      <span className="agent-identity font-semibold">{row.id}</span>
                      <span className="text-muted-foreground">Agent 库</span>
                      <span className="text-muted-foreground">基础模型 {model}</span>
                      <span className="text-muted-foreground">
                        {Array.isArray(latestTools) ? `${latestTools.length} 个工具` : "工具数未知"}
                      </span>
                      <span className="ml-auto text-primary">历史 {row.versions.length} 个版本</span>
                    </button>
                    {open && (
                      <div className="space-y-2 border-t border-border p-2">
                        {row.versions.map((version) => (
                          <div key={JSON.stringify([version.id, version.version])} className="space-y-1 border border-border p-2">
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                              <span className="font-mono font-semibold">v{version.version}</span>
                              <span className="text-muted-foreground">{versionTime(version.created_at)}</span>
                              <span className="text-muted-foreground">模型 {agentModelLabel(version)}</span>
                            </div>
                            <p className="break-all font-mono text-muted-foreground" title={personalPrompt(version) ?? ""}>
                              {promptSummary(version)}
                            </p>
                            <details className="text-muted-foreground">
                              <summary className="cursor-pointer">prompt 全文与模型字段</summary>
                              <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono">
                                {personalPrompt(version) ?? "后端未提供"}
                              </pre>
                              <dl className="mt-1 space-y-0.5">
                                {version.model?.provider_id && <div>provider_id：{version.model.provider_id}</div>}
                                {version.model?.base_url && <div className="break-all">base_url：{version.model.base_url}</div>}
                                {version.model?.api && <div>api：{version.model.api}</div>}
                                {version.model?.credential_ref && <div className="break-all">credential_ref：{version.model.credential_ref}</div>}
                                {typeof version.model?.network === "boolean" && <div>network：{version.model.network ? "允许" : "禁用"}</div>}
                                {version.profile && <div>profile：{version.profile}</div>}
                              </dl>
                            </details>
                            <div className="flex gap-2">
                              <Button type="button" size="sm" variant="outline" disabled={busy}
                                onClick={() => loadVersion(version, "draft")}>载入历史版本</Button>
                              <Button type="button" size="sm" disabled={busy}
                                onClick={() => loadVersion(version, "save")}>修改配置</Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>

          <div className="space-y-2 border-t border-border pt-3">
            <Button type="button" size="sm" variant="outline" disabled={busy}
              onClick={() => {
                setFormOpen((previous) => !previous);
                setHint("");
              }}>
              {formOpen ? "收起表单" : "+ 新建 Agent"}
            </Button>
            {hint && <p role="status" className="text-muted-foreground">{hint}</p>}
            {formOpen && (
              <form onSubmit={(event) => void save(event)} className="space-y-3" aria-busy={busy}>
                <label className="block space-y-1">Agent ID
                  <input className={fieldClass} value={draft.id} required maxLength={64} disabled={busy}
                    onChange={(event) => setDraft({...draft, id: event.target.value})} />
                  <span className="block text-muted-foreground">1–32 位字母、数字、下划线、连字符或中文（与命令 @提及同一规则）。</span>
                </label>
                <label className="block space-y-1">基座模型配置
                  <select className={fieldClass} value={draft.profile} required disabled={busy}
                    onChange={(event) => setDraft({...draft, profile: event.target.value})}>
                    <option value="">选择启动配置</option>
                    {draft.profile && !library.profiles.includes(draft.profile) &&
                      <option value={draft.profile} disabled>{draft.profile}（当前不可用）</option>}
                    {library.profiles.map((profile) => <option key={profile} value={profile}>{profile}</option>)}
                  </select>
                </label>
                <label className="block space-y-1">Personal prompt
                  <textarea rows={6} className={fieldClass} value={draft.prompt} required maxLength={10_000} disabled={busy}
                    onChange={(event) => setDraft({...draft, prompt: event.target.value})} />
                </label>
                <Button type="submit" size="sm" disabled={busy || !canSave}>
                  {busy ? "保存中…" : "保存"}
                </Button>
                {saved && <p role="status">{saved}</p>}
              </form>
            )}
          </div>
        </div>
      ) : !error && <p role="status" className="text-xs">正在加载 Agent 版本库…</p>}
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      {!library && error && <Button type="button" size="sm" variant="outline" onClick={() => {
        setError("");
        setRetry((attempt) => attempt + 1);
      }}>重新加载</Button>}
    </dialog>
  );
}
