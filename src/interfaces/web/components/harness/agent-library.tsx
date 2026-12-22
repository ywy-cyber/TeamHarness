"use client";

import { AGENT_COLOR_PRESETS, agentHue, agentTheme } from "@/lib/agent-theme";

import { useEffect, useState, type FormEvent } from "react";
import { UsersRound } from "lucide-react";
import { ToolRows } from "./tool-rows";

import { Button } from "@/components/ui/button";
import {
  agentLibrary,
  agentModelLabel,
  type HarnessConfig,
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

export function AgentRepository({config, saveColor, colorsBusy}: {
  config: HarnessConfig;
  saveColor: (id: string, hue: number | null) => Promise<void>;
  colorsBusy: boolean;
}) {
  const [library, setLibrary] = useState<AgentLibrary | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void agentLibrary.list(controller.signal).then((result) => {
      if (!controller.signal.aborted) setLibrary(result);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(String(reason));
    });
    return () => controller.abort();
  }, [retry]);

  const rows = buildRows(library?.versions ?? []);
  function update(version: AgentVersion) {
    setLibrary(current => current && {...current, versions: [version, ...current.versions.filter(
      entry => entry.id !== version.id || entry.version !== version.version)]});
  }
  return <section id="agents" className="settings-section">
    <h2 className="settings-heading"><UsersRound aria-hidden="true" />Agents 仓库</h2>
    <p className="text-muted-foreground">展开卡片配置默认工具：新建默认装载全部可选工具，取消勾选即可关闭。保存会创建新版本，使用该 Agent 的会话下次运行时采用最新版本；会话权限只在工具调用时生效。</p>
    {error && <div role="alert">{error} <Button onClick={() => { setError(""); setRetry(retry + 1); }}>重新加载</Button></div>}
    {!library && !error && <p role="status">正在读取版本库…</p>}
    {library && <>
      {rows.map(({id, versions}) => <details key={id} {...agentTheme(id, config.agent_colors)} className="rounded-lg border border-border bg-background/50">
        <summary className="cursor-pointer p-4 hover:bg-muted/40">
          <span className="agent-identity ml-2 font-semibold">{id}</span>
          <span className="ml-4 text-xs text-muted-foreground">v{versions[0].version} · {agentModelLabel(versions[0])} · {versions[0].tools ? `${versions[0].tools.length} 个可选工具` : "默认全部工具"}</span>
        </summary>
        {config.agent_colors && <AgentColorControl id={id} config={config} busy={colorsBusy} save={saveColor} />}
        <AgentEditor config={config} versions={versions} update={update} ids={rows.map(row => row.id)} />
      </details>)}
      <details className="rounded-lg border border-dashed border-border">
        <summary className="cursor-pointer p-4 text-primary">＋ 新建 Agent</summary>
        <AgentEditor config={config} versions={[]} update={update} ids={rows.map(row => row.id)} />
      </details>
    </>}
  </section>;
}

function AgentColorControl({id, config, busy, save}: {
  id: string; config: HarnessConfig; busy: boolean; save: (id: string, hue: number | null) => Promise<void>;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const customized = !!config.agent_colors && Object.hasOwn(config.agent_colors, id);
  const saved = agentHue(id, config.agent_colors);
  const selected = draft ?? saved;
  const disabled = busy || !config.system_prompt.editable || !config.revision;
  return <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2">
    <label className="flex items-center gap-2">
      <span className="rounded px-1.5" {...agentTheme(id, {[id]: selected})}><span className="agent-identity">主题色</span></span>
      <select className="rounded border border-border bg-background px-2 py-1" aria-label={`${id} 主题色`}
        value={selected} disabled={disabled} onChange={event => setDraft(Number(event.target.value))}>
        {!AGENT_COLOR_PRESETS.some(([hue]) => hue === selected) && <option value={selected}>色相 {selected}°</option>}
        {AGENT_COLOR_PRESETS.map(([hue, label]) => <option key={hue} value={hue}>{label}</option>)}
      </select>
    </label>
    <Button type="button" size="sm" variant="outline" disabled={disabled || draft === null || (customized && draft === saved)}
      onClick={() => { if (draft !== null) void save(id, draft); }}>保存主题色</Button>
    <Button type="button" size="sm" variant="ghost" disabled={disabled || !customized}
      onClick={() => { setDraft(null); void save(id, null); }}>恢复默认</Button>
  </div>;
}

function versionDraft(version?: AgentVersion) {
  return version ? {id: version.id, profile: version.profile ?? "", prompt: personalPrompt(version) ?? "", tools: version.tools, skills: version.skills ?? []}
    : {...emptyDraft, tools: undefined, skills: [] as string[]};
}

function AgentEditor({config, versions, update, ids = []}: {
  config: HarnessConfig; versions: AgentVersion[]; update: (version: AgentVersion) => void; ids?: string[];
}) {
  const [draft, setDraft] = useState(() => versionDraft(versions[0]));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const profile = config.profiles.find(item => item.name === draft.profile);
  const catalog = config.tool_catalog ?? [];
  // 工具装载与权限分离：所有已注册的可选工具都可为 Agent 装载；
  // 新建或未显式配置时默认全部勾选，自定义时取消勾选部分工具即可。
  const optionalNames = catalog.filter(item => !item.required).map(item => item.name);
  const skills = config.skills?.items ?? [];
  const missing = draft.skills.filter(name => !skills.some(item => item.name === name));
  const selected = draft.tools ?? optionalNames;
  const id = draft.id.trim();
  const previous = versions[0]?.id;
  const renaming = !!previous && id !== previous;
  const duplicate = ids.some(name => name !== previous && name.toLowerCase() === id.toLowerCase());
  const validId = id === previous || (/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id) && !/^(user|system|harness|all)$/i.test(id));
  const canSave = !duplicate && validId && (renaming || (!missing.length && profile && catalog.length &&
    draft.prompt.trim() && draft.prompt.length <= 10000));
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || busy) return;
    if (renaming && !window.confirm(`将 ${previous} 改为 ${id}？所有未归档会话和版本将同步更新。本次只修改 ID，页面刷新后其他未保存的编辑将丢失。`)) return;
    setBusy(true); setError(""); setSaved("");
    try {
      if (renaming) {
        const result = await agentLibrary.rename(previous, id);
        if (result.warning) window.alert(result.warning);
        window.location.reload();
        return;
      }
      const version = await agentLibrary.create({...draft, id: draft.id.trim(), tools: draft.tools});
      update(version);
      setDraft(versionDraft(versions.length ? version : undefined));
      setSaved(`已保存 ${version.id} · v${version.version}`);
    } catch (reason) {
      setError(`${renaming ? "修改 ID" : "保存版本"}：${String(reason)}`);
    } finally { setBusy(false); }
  }
  return <div className="space-y-4 border-t border-border p-4">
    {versions.length > 0 && <details>
      <summary className="cursor-pointer text-muted-foreground">版本历史（{versions.length}）</summary>
                        {versions.map((version) => (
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
                            <p>技能：{version.skills?.join("、") || "无"}</p>
                            <p>可选工具：{version.tools === undefined ? "默认全部工具" : (version.tools.length ? version.tools.join("、") : "无")}</p>
                            <Button type="button" size="sm" variant="outline" disabled={busy}
                              onClick={() => {setDraft(versionDraft(version)); setError(""); setSaved(`已载入 v${version.version}，尚未保存`);}}>载入历史版本</Button>
                          </div>
                        ))}
    </details>}
    <form onSubmit={save} className="space-y-3">
      <fieldset disabled={busy} className="grid gap-4 lg:grid-cols-2">
        <label>Agent ID
          <input className={fieldClass} value={draft.id} required maxLength={32}
            onChange={event => setDraft({...draft, id: event.target.value})} />
          {duplicate && <span role="alert">该 ID 已存在，请展开对应卡片。</span>}
          {id && !validId && <span role="alert">以英文字母或数字开头，可含下划线和连字符，不能使用系统保留名。</span>}
          {renaming && <span className="block text-xs text-amber-300">全局改名，保留版本和上下文。请等关联会话空闲后单独保存 ID。</span>}
        </label>
        <label>模型供应商
          <select className={fieldClass} value={draft.profile} required onChange={event => setDraft({...draft, profile: event.target.value})}>
            <option value="">选择供应商</option>
            {draft.profile && !profile && <option disabled value={draft.profile}>{draft.profile}（不可用）</option>}
            {config.profiles.map(item => <option key={item.name} value={item.name}>{item.name} · {item.model}</option>)}
          </select>
        </label>
        <label className="lg:col-span-2">个人提示词
          <textarea className="prompt-editor mt-1.5" rows={3} value={draft.prompt} required maxLength={10000}
            onChange={event => setDraft({...draft, prompt: event.target.value})} />
        </label>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-semibold">默认工具</h3>
        <span className="text-xs text-muted-foreground">{draft.tools === undefined ? "默认全部可选工具，取消勾选即可关闭" : `已选择 ${selected.length} 项可选工具`} · 必需工具不能取消 · 会话权限只在调用时放行或拒绝</span>
        {draft.tools !== undefined && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setDraft({...draft, tools: undefined})}>恢复默认（全部工具）</Button>}
      </div>
      {catalog.length ? <ToolRows catalog={catalog} allowed={optionalNames} selected={selected} disabled={busy || !profile}
        onChange={tools => setDraft({...draft, tools})} /> : <p role="alert">缺少工具目录，暂不能保存。</p>}
      {config.skills && <details>
        <summary className="cursor-pointer font-semibold">Skills · 已选择 {draft.skills.length} 项</summary>
        <p className="my-2 text-muted-foreground">默认不授予技能。按需加载说明，不授予额外工具权限。</p>
        {missing.length > 0 && <Button type="button" size="sm" variant="outline" disabled={busy}
          onClick={() => setDraft({...draft, skills: draft.skills.filter(name => !missing.includes(name))})}>移除不可用技能：{missing.join("、")}</Button>}
        {skills.length ? <ToolRows catalog={skills.map(item => ({...item, required: false}))}
          allowed={skills.map(item => item.name)} selected={draft.skills} disabled={busy}
          onChange={skills => setDraft({...draft, skills})} /> : <a href="#skills">配置 Skills 根目录</a>}
      </details>}
      <Button type="submit" formNoValidate={renaming} disabled={!canSave || busy}>{busy ? "保存中…" : renaming ? "仅修改 Agent ID" : versions.length ? "保存为新版本" : "创建 Agent"}</Button>
      {saved && <p role="status">{saved}</p>}
      {error && <p role="alert" className="text-rose-300">{error}</p>}
    </form>
  </div>;
}
