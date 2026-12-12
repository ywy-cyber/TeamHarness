"use client";

import { useEffect, useRef, useState } from "react";
import { Plus, Settings, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { harnessApi, type HarnessConfig, type HarnessProfileDraft } from "@/lib/harness-api";

const fieldClass = "w-full rounded-sm border border-border bg-background p-1.5 font-mono text-[11px]";

/** 顶部按钮：Harness 管理（system prompt 与模型供应商）。 */
export function HarnessAdminControl() {
  const [open, setOpen] = useState(false);
  return <>
    <Button type="button" size="sm" variant="outline" title="Harness 系统规范与模型供应商"
      onClick={() => setOpen(true)} className="gap-1.5">
      <Settings className="size-3.5" aria-hidden="true" />
      Harness 管理
    </Button>
    {open && <HarnessDialog onClose={() => setOpen(false)} />}
  </>;
}

function toDraft(config: HarnessConfig): HarnessProfileDraft[] {
  return config.profiles.map(profile => ({
    name: profile.name,
    provider_id: profile.provider_id ?? "",
    base_url: profile.base_url ?? "",
    model: profile.model ?? "",
    network: Boolean(profile.network),
    key: "",
  }));
}

function HarnessDialog({onClose}: {onClose: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [config, setConfig] = useState<HarnessConfig | null>(null);
  const [draft, setDraft] = useState("");
  const [profiles, setProfiles] = useState<HarnessProfileDraft[]>([]);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  useEffect(() => { if (dialog.current && !dialog.current.open) dialog.current.showModal(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    harnessApi().read(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setConfig(result);
      setDraft(result.system_prompt.prompt);
      setProfiles(toDraft(result));
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => controller.abort();
  }, []);

  function patchProfile(index: number, patch: Partial<HarnessProfileDraft>) {
    setProfiles(list => list.map((profile, at) => at === index ? {...profile, ...patch} : profile));
  }

  async function saveSystemPrompt() {
    if (!config || busy || !draft.trim()) return;
    setBusy(true); setError(""); setSaved("");
    try {
      const next = await harnessApi().savePrompt(draft, config.revision);
      setConfig(next);
      setDraft(next.system_prompt.prompt);
      setSaved(`系统规范已保存 · v${next.system_prompt.version}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setBusy(false); }
  }

  async function saveProfiles() {
    if (!config || busy || !profiles.length) return;
    setBusy(true); setError(""); setSaved("");
    try {
      const next = await harnessApi().saveProfiles(profiles, config.revision);
      setConfig(next);
      setProfiles(toDraft(next));
      setSaved(`供应商已保存（${next.profiles.length} 个）`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setBusy(false); }
  }

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="harness-title"
      className="fixed inset-0 m-auto max-h-[88dvh] w-[min(94vw,52rem)] space-y-4 overflow-auto border border-border bg-card p-5 text-foreground backdrop:bg-black/65">
      <div className="flex items-center justify-between">
        <h2 id="harness-title" className="text-sm font-semibold">Harness 管理</h2>
        <Button type="button" size="sm" variant="ghost" onClick={() => dialog.current?.close()}>关闭</Button>
      </div>

      {!config && !error && <p role="status" className="text-xs text-muted-foreground">正在读取 Harness 配置…</p>}
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}

      {config && (
        <div className="space-y-5 text-xs">
          <section className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold">Harness 系统规范（最高层）</h3>
              <span className="text-muted-foreground">来源 {config.system_prompt.source} · v{config.system_prompt.version}</span>
              {!config.system_prompt.editable && <span className="text-rose-300">当前配置只读</span>}
            </div>
            <textarea rows={10} value={draft} onChange={event => setDraft(event.target.value)}
              disabled={busy || !config.system_prompt.editable}
              className="w-full rounded-sm border border-border bg-background p-2 font-mono text-[11px]" />
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" disabled={busy || !config.system_prompt.editable || !draft.trim()}
                onClick={() => void saveSystemPrompt()}>{busy ? "保存中…" : "保存系统规范"}</Button>
            </div>
          </section>

          <section className="space-y-2 border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold">模型供应商</h3>
              <span className="text-muted-foreground">
                凭据写入独立文件并注入环境变量，主配置只留 env: 引用
              </span>
            </div>

            {profiles.map((profile, index) => (
              <div key={`${profile.name}-${index}`} className="space-y-2 rounded-sm border border-border p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <input className={`${fieldClass} max-w-40`} value={profile.name} readOnly
                    aria-label="供应商名" title="供应商名（新增后可改）" />
                  {profile.name === config.active && <span className="text-primary">当前使用</span>}
                  <label className="ml-auto flex items-center gap-1.5 text-muted-foreground">
                    <input type="checkbox" checked={profile.network}
                      onChange={event => patchProfile(index, {network: event.target.checked})} />
                    允许联网
                  </label>
                  <Button type="button" size="sm" variant="ghost" className="text-rose-200"
                    disabled={busy || profiles.length <= 1}
                    onClick={() => setProfiles(list => list.filter((_, at) => at !== index))}>
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="block text-muted-foreground">base_url</span>
                    <input className={fieldClass} value={profile.base_url} placeholder="https://api.example.com/v1"
                      onChange={event => patchProfile(index, {base_url: event.target.value})} />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-muted-foreground">模型</span>
                    <input className={fieldClass} value={profile.model} placeholder="deepseek-chat"
                      onChange={event => patchProfile(index, {model: event.target.value})} />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-muted-foreground">provider_id</span>
                    <input className={fieldClass} value={profile.provider_id} placeholder="deepseek"
                      onChange={event => patchProfile(index, {provider_id: event.target.value})} />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-muted-foreground">API Key</span>
                    <input className={fieldClass} type="password" value={profile.key ?? ""}
                      placeholder={config.profiles.find(saved => saved.name === profile.name)?.key_present ? "已配置（留空不修改）" : "未配置"}
                      onChange={event => patchProfile(index, {key: event.target.value})} />
                  </label>
                </div>
              </div>
            ))}

            <div className="flex flex-wrap items-center gap-2">
              <input className={`${fieldClass} max-w-40`} value={newName} placeholder="新供应商名"
                onChange={event => setNewName(event.target.value)} />
              <Button type="button" size="sm" variant="outline" disabled={busy || !newName.trim()}
                onClick={() => {
                  const name = newName.trim();
                  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name) || profiles.some(profile => profile.name === name)) {
                    setError("供应商名须为 1–32 位字母、数字、下划线或连字符，且不能重复");
                    return;
                  }
                  setProfiles(list => [...list, {name, provider_id: "", base_url: "", model: "", network: true, key: ""}]);
                  setNewName("");
                  setError("");
                }}>
                <Plus className="size-3.5" aria-hidden="true" /> 新增供应商
              </Button>
              <Button type="button" size="sm" disabled={busy || !profiles.length}
                onClick={() => void saveProfiles()}>{busy ? "保存中…" : "保存供应商"}</Button>
              {saved && <span role="status" className="text-muted-foreground">{saved}</span>}
            </div>
          </section>
        </div>
      )}
    </dialog>
  );
}
