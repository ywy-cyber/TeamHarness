"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, Blocks, Plus, Server, SquareTerminal, Trash2 } from "lucide-react";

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
  const groups = new Map<string, HarnessProfileDraft>();
  for (const p of config.profiles) {
    const name = p.provider ?? p.name;
    const group = groups.get(name) ?? {name, provider_id:p.provider_id ?? "", base_url:p.base_url ?? "",
      api:p.api ?? "openai-responses", network:!!p.network, key:"", models:[]};
    group.models.push({name:p.name, model:p.model ?? "", context_window:p.context_window ?? 1048576, max_output:p.max_output ?? 131072, reasoning_effort:p.reasoning_effort ?? "default"});
    groups.set(name,group);
  }
  return [...groups.values()];
}

export function HarnessSettings() {
  const session = useSearchParams().get("session");
  const [config, setConfig] = useState<HarnessConfig | null>(null);
  const [draft, setDraft] = useState("");
  const [profiles, setProfiles] = useState<HarnessProfileDraft[]>([]);
  const [newName, setNewName] = useState("");
  const [skillsRoot, setSkillsRoot] = useState("");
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
      setSkillsRoot(result.skills?.root ?? "");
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
      setSaved(`系统规范已保存 · v${next.system_prompt.version}。已有上下文将在各自下次成功压缩时更新。`);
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

  async function saveAgentColor(id: string, hue: number | null) {
    if (!config?.revision || !config.system_prompt.editable || busy) return;
    setBusy(true); setError(""); setSaved("");
    try {
      const next = await harnessApi().saveAgentColor(id, hue, config.revision);
      setConfig(next);
      setSaved(hue === null ? `${id} 已恢复默认主题色` : `${id} 的主题色已保存`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setBusy(false); }
  }

  async function saveSkillsRoot(value: string | null) {
    if (!config || busy) return;
    setBusy(true); setError(""); setSaved("");
    try {
      const next = await harnessApi().saveSkillsRoot(value, config.revision);
      setConfig(next);
      setSkillsRoot(next.skills?.root ?? "");
      setSaved(`技能目录已更新 · ${next.skills?.items.length ?? 0} 项`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setBusy(false); }
  }


  return (
    <main className="mx-auto h-dvh w-full max-w-6xl overflow-y-auto overscroll-contain px-3 pb-16 text-foreground sm:px-6">
      <header className="sticky top-0 z-10 mb-6 flex flex-wrap items-center gap-3 border-b border-border bg-background/95 py-4 backdrop-blur">
        <Link href={session ? `/?session=${encodeURIComponent(session)}` : "/"} className="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"><ArrowLeft className="size-4" />返回对话</Link>
        <h1 className="text-2xl font-bold tracking-tight sm:text-[26px]">Harness 管理</h1>
        <nav aria-label="管理分区" className="flex w-full overflow-x-auto rounded-xl border border-border bg-card p-1 text-xs whitespace-nowrap text-muted-foreground sm:text-sm md:ml-auto md:w-auto [&_a]:grow [&_a]:rounded-lg [&_a]:px-2 [&_a]:py-1.5 [&_a]:text-center [&_a:hover]:bg-muted [&_a:hover]:text-primary"><a href="#providers">模型供应商</a><a href="#agents">Agents 仓库</a><a href="#prompt">宏观提示词</a>{config?.skills && <a href="#skills">Skills</a>}</nav>
        {saved && <span role="status" className="text-sm text-primary">{saved}</span>}
        {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
      </header>
      {!config && !error && <p role="status">正在读取 Harness 配置…</p>}
      {config && (
        <div className="space-y-7 text-sm">
          <section id="providers" className="settings-section">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <h2 className="settings-heading"><Server aria-hidden="true" />模型供应商</h2>
              <span className="text-xs text-muted-foreground">
                凭据写入独立文件并注入环境变量，主配置只留 env: 引用
              </span>
            </div>

            {profiles.map((profile, index) => (
              <div key={`${profile.name}-${index}`} className="space-y-4 rounded-xl border border-border bg-background/50 p-3 sm:p-5">
                <div className="flex flex-wrap items-center gap-2">
                  <input className={`${fieldClass} max-w-40`} value={profile.name} readOnly
                    aria-label="供应商名" title="供应商名" />
                  {profile.models.some(model => model.name === config.active) && <span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">当前使用</span>}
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
                <div className="grid gap-4 text-xs sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="block text-muted-foreground">接口地址</span>
                    <input className={fieldClass} value={profile.base_url} placeholder="https://api.example.com/v1"
                      onChange={event => patchProfile(index, {base_url: event.target.value})} />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-muted-foreground">供应商 ID</span>
                    <input className={fieldClass} value={profile.provider_id} placeholder="deepseek"
                      onChange={event => patchProfile(index, {provider_id: event.target.value})} />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-muted-foreground">API 协议</span>
                    <select className={fieldClass} value={profile.api}
                      onChange={event => patchProfile(index, {api: event.target.value === "openai-chat-completions"
                        ? "openai-chat-completions" : "openai-responses"})}>
                      <option value="openai-responses">OpenAI Responses（默认）</option>
                      <option value="openai-chat-completions">Chat Completions</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="block text-muted-foreground">API Key</span>
                    <input className={fieldClass} type="password" value={profile.key ?? ""}
                      placeholder={config.profiles.find(saved => (saved.provider ?? saved.name) === profile.name)?.key_present ? "已配置（留空不修改）" : "未配置"}
                      onChange={event => patchProfile(index, {key: event.target.value})} />
                  </label>
                </div>
                {profile.models.map((m, n) => <div key={n} className="grid items-end gap-3 rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground sm:grid-cols-3 [&_input]:mt-1.5 [&_input]:text-foreground [&_select]:mt-1.5 [&_select]:text-foreground">
                  <h3 className="col-span-full flex items-center gap-2 text-sm font-semibold text-foreground wrap-anywhere"><span className="font-mono text-xs text-primary">{String(n + 1).padStart(2, '0')}</span>{m.model || "新模型"}</h3>
                  {([['name','配置 ID'],['model','模型 ID'],['context_window','上下文窗口'],['max_output','单次最大输出']] as const).map(([field,label]) => <label key={field}>{label}<input className={fieldClass} value={m[field]} type={typeof m[field] === 'number' ? 'number' : 'text'} readOnly={field === 'name' && config.profiles.some(p=>p.name===m.name)} onChange={e=>patchProfile(index,{models:profile.models.map((v,j)=>j===n?{...v,[field]:typeof m[field]==='number'?Number(e.target.value):e.target.value}:v)})} /></label>)}
                  <label>默认思考强度<select className={fieldClass} value={m.reasoning_effort} onChange={e=>patchProfile(index,{models:profile.models.map((v,j)=>j===n?{...v,reasoning_effort:e.target.value}:v)})}>{effortChoices.map(v=><option key={v} value={v}>{effortLabels[v]}</option>)}</select></label>
                  <Button type="button" variant="ghost" disabled={m.name===config.active || busy} onClick={()=>patchProfile(index,{models:profile.models.filter((_,j)=>j!==n)})}>移除模型</Button>
                </div>)}
                <Button type="button" variant="outline" disabled={busy} onClick={()=>patchProfile(index,{models:[...profile.models,{name:"",model:"",context_window:1048576,max_output:131072,reasoning_effort:"default"}]})}>新增模型</Button>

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
                  setProfiles(list => [...list, {name, provider_id: "", base_url: "", api: "openai-responses",
                    models: [], network: true, key: ""}]);
                  setNewName("");
                  setError("");
                }}>
                <Plus className="size-3.5" aria-hidden="true" /> 新增供应商
              </Button>
              <Button type="button" size="sm" disabled={busy || !profiles.length}
                onClick={() => void saveProfiles()}>{busy ? "保存中…" : "保存供应商"}</Button>

            </div>
          </section>
          <AgentRepository config={config} saveColor={saveAgentColor} colorsBusy={busy} />
          <section id="prompt" className="settings-section">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="settings-heading"><SquareTerminal aria-hidden="true" />Harness 宏观提示词</h2>
              <span className="ml-auto text-xs text-muted-foreground wrap-anywhere">来源 {config.system_prompt.source} · v{config.system_prompt.version}</span>
              {!config.system_prompt.editable && <span className="text-rose-300">当前配置只读</span>}
            </div>
            <textarea aria-label="Harness 宏观提示词" rows={4} value={draft} onChange={event => setDraft(event.target.value)}
              disabled={busy || !config.system_prompt.editable}
              className="prompt-editor font-mono" />
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" disabled={busy || !config.system_prompt.editable || !draft.trim()}
                onClick={() => void saveSystemPrompt()}>{busy ? "保存中…" : "保存宏观提示词"}</Button>
            </div>
          </section>

          {config.skills && <section id="skills" className="settings-section">
            <h2 className="settings-heading"><Blocks aria-hidden="true" />Skills <span className="rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">{config.skills.items.length} 项</span></h2>
            <p className="text-muted-foreground">{config.skills.configured ? "自定义" : "默认"}目录 · {config.skills.ready ? "可用" : "不可用"}。每个子目录包含一份 SKILL.md，支持目录软链接。只选择可信目录，同名技能会沿用已有授权。</p>
            <input aria-label="Skills 根目录" className={fieldClass} disabled={busy} value={skillsRoot}
              onChange={event => setSkillsRoot(event.target.value)} placeholder="请输入绝对路径" />
            <div className="flex gap-2">
              <Button size="sm" disabled={busy || !skillsRoot.trim()} onClick={() => void saveSkillsRoot(skillsRoot.trim())}>保存并扫描</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void saveSkillsRoot(null)}>恢复默认目录</Button>
            </div>
            {config.skills.invalid.length > 0 && <p className="break-all text-amber-500">未加载（检查目录名、文件及元数据）：{config.skills.invalid.join("、")}</p>}
          </section>}
        </div>
      )}
    </main>
  );
}
