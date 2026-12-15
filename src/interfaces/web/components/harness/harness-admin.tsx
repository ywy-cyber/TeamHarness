"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, Plus, Trash2 } from "lucide-react";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { AgentRepository } from "./agent-library";
import { Button } from "@/components/ui/button";
import { harnessApi, type HarnessConfig, type HarnessProfileDraft } from "@/lib/harness-api";

const fieldClass = "w-full rounded-sm border border-border bg-background p-2 font-mono text-sm";
const effortLabels: Record<string, string> = {
  default: "模型默认", off: "关闭", low: "低", medium: "中", high: "高", max: "最高",
};
const effortChoices = ["default", "off", "low", "medium", "high", "max"];

function toDraft(config: HarnessConfig): HarnessProfileDraft[] {
  return config.profiles.map(profile => ({
    name: profile.name,
    provider_id: profile.provider_id ?? "",
    base_url: profile.base_url ?? "",
    model: profile.model ?? "",
    network: Boolean(profile.network),
    reasoning_effort: profile.reasoning_effort ?? "default",
    key: "",
  }));
}

export function HarnessSettings() {
  const session = useSearchParams().get("session");
  const [config, setConfig] = useState<HarnessConfig | null>(null);
  const [draft, setDraft] = useState("");
  const [profiles, setProfiles] = useState<HarnessProfileDraft[]>([]);
  const [newName, setNewName] = useState("");
  const [piRoot, setPiRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    harnessApi().read(controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setConfig(result);
      setDraft(result.system_prompt.prompt);
      setProfiles(toDraft(result));
      setPiRoot(result.pi_root?.value ?? "");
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

  async function savePiRoot(value: string | null) {
    if (!config || busy) return;
    setBusy(true); setError(""); setSaved("");
    try {
      const next = await harnessApi().savePiRoot(value, config.revision);
      setConfig(next);
      setPiRoot(next.pi_root?.value ?? "");
      setSaved(value ? "Pi 模块根已保存" : "已清空，回退到自动探测");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setBusy(false); }
  }

  return (
    <main className="mx-auto h-dvh w-[min(96vw,100rem)] overflow-y-auto overscroll-contain pb-16 text-foreground">
      <header className="sticky top-0 z-10 mb-5 flex flex-wrap items-center gap-4 border-b border-border bg-background/95 py-4 backdrop-blur">
        <Link href={session ? `/?session=${encodeURIComponent(session)}` : "/"} className="flex items-center gap-1 text-sm text-primary"><ArrowLeft className="size-4" />返回对话</Link>
        <h1 className="text-lg font-semibold">Harness 管理</h1>
        <nav className="ml-auto flex gap-4 text-sm text-muted-foreground"><a href="#providers">模型供应商</a><a href="#agents">Agents 仓库</a><a href="#prompt">宏观提示词</a><a href="#piroot">Pi 模块根</a></nav>
        {saved && <span role="status" className="text-sm text-primary">{saved}</span>}
        {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
      </header>
      {!config && !error && <p role="status">正在读取 Harness 配置…</p>}
      {config && (
        <div className="space-y-5 text-sm">
          <section id="providers" className="scroll-mt-24 space-y-3 rounded-xl border border-border bg-card p-4 sm:p-6">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold">01 · 模型供应商</h3>
              <span className="text-muted-foreground">
                凭据写入独立文件并注入环境变量，主配置只留 env: 引用
              </span>
            </div>

            {profiles.map((profile, index) => (
              <div key={`${profile.name}-${index}`} className="space-y-2 rounded-sm border border-border p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <input className={`${fieldClass} max-w-40`} value={profile.name} readOnly
                    aria-label="供应商名" title="供应商名" />
                  {profile.name === config.active && <span className="text-primary">当前使用</span>}
                  <label className="ml-auto flex items-center gap-1.5 text-muted-foreground">
                    <input type="checkbox" checked={profile.network}
                      onChange={event => patchProfile(index, {network: event.target.checked})} />
                    允许联网
                  </label>
                  <Button type="button" size="sm" variant="ghost" className="text-rose-200"
                    aria-label={`删除供应商 ${profile.name}`} disabled={busy || profiles.length <= 1}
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
                    <span className="block text-muted-foreground">默认思考强度</span>
                    <select className={fieldClass} value={profile.reasoning_effort ?? "default"}
                      onChange={event => patchProfile(index, {reasoning_effort: event.target.value})}>
                      {effortChoices.map(value => <option key={value} value={value}>{effortLabels[value] ?? value}</option>)}
                    </select>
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
                  setProfiles(list => [...list, {name, provider_id: "", base_url: "", model: "", network: true, reasoning_effort: "default", key: ""}]);
                  setNewName("");
                  setError("");
                }}>
                <Plus className="size-3.5" aria-hidden="true" /> 新增供应商
              </Button>
              <Button type="button" size="sm" disabled={busy || !profiles.length}
                onClick={() => void saveProfiles()}>{busy ? "保存中…" : "保存供应商"}</Button>

            </div>
          </section>
          <AgentRepository config={config} />
          <section id="prompt" className="scroll-mt-24 space-y-3 rounded-xl border border-border bg-card p-4 sm:p-6">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold">03 · Harness 宏观提示词</h3>
              <span className="text-muted-foreground">来源 {config.system_prompt.source} · v{config.system_prompt.version}</span>
              {!config.system_prompt.editable && <span className="text-rose-300">当前配置只读</span>}
            </div>
            <textarea aria-label="Harness 宏观提示词" rows={26} value={draft} onChange={event => setDraft(event.target.value)}
              disabled={busy || !config.system_prompt.editable}
              className="w-full rounded-sm border border-border bg-background p-4 font-mono text-sm leading-6" />
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" disabled={busy || !config.system_prompt.editable || !draft.trim()}
                onClick={() => void saveSystemPrompt()}>{busy ? "保存中…" : "保存宏观提示词"}</Button>
            </div>
          </section>
          <section id="piroot" className="scroll-mt-24 space-y-3 rounded-xl border border-border bg-card p-4 sm:p-6">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold">04 · Pi 模块根</h3>
              <span className="text-muted-foreground">
                {config.pi_root?.source === "config" ? "已保存" :
                  config.pi_root?.source === "detected" ? "自动探测" : "未探测到"}
                {" · "}{config.pi_root?.valid ? "可用" : "不可用"}
              </span>
              {(config.pi_root?.missing?.length ?? 0) > 0 && (
                <span className="text-rose-300">缺 {config.pi_root?.missing.join("、")}</span>
              )}
            </div>
            <label className="space-y-1">
              <span className="block text-muted-foreground">
                PI_MODULES_ROOT（需包含 pi-coding-agent、pi-agent-core、pi-ai 1.7.0）
              </span>
              <input className={fieldClass} value={piRoot} aria-label="Pi 模块根" disabled={busy}
                placeholder={config.pi_root?.detected ?? "未探测到默认安装位置，请手动填写"}
                onChange={event => setPiRoot(event.target.value)} />
            </label>
            {config.pi_root?.detected && config.pi_root.detected !== piRoot && (
              <p className="text-muted-foreground">自动探测：{config.pi_root.detected}</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" disabled={busy || !piRoot.trim()}
                onClick={() => void savePiRoot(piRoot.trim())}>{busy ? "保存中…" : "保存 Pi 模块根"}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy || !config.pi_root?.value}
                onClick={() => void savePiRoot(null)}>清空（回退自动探测）</Button>
            </div>
          </section>

        </div>
      )}
    </main>
  );
}
