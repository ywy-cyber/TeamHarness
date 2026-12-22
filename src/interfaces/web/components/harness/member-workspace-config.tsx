"use client";

import {useEffect, useMemo, useState} from "react";
import {conversationApi, type MemberTools} from "@/lib/harness-api";

const labels: Record<string, string> = {default: "模型默认", off: "关闭", low: "低", medium: "中", high: "高", max: "最高"};

function effortLabel(value: string, modelDefault?: string) {
  const label = labels[value] ?? value;
  if (value === "default" && modelDefault && modelDefault !== "default") {
    return `${label}（${labels[modelDefault] ?? modelDefault}）`;
  }
  return label;
}

export function MemberWorkspaceConfig({sessionId, agent}: {sessionId: string; agent: string}) {
  const api = useMemo(() => conversationApi(sessionId), [sessionId]);
  const [current, setCurrent] = useState<MemberTools | null>(null);
  const [prompt, setPrompt] = useState("");
  const [workspace, setWorkspace] = useState<Awaited<ReturnType<typeof api.workspacePrompt>> | null>(null);
  const [effort, setEffort] = useState("default");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api.workspacePrompt(agent, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setWorkspace(value);
      setPrompt(value.content);
    }).catch(error => { if (!controller.signal.aborted) setNotice(String(error)); });
    void api.memberTools(agent, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setCurrent(value);
      setEffort(value.reasoning_effort ?? "default");
    }).catch(error => { if (!controller.signal.aborted) setNotice(String(error)); });
    return () => controller.abort();
  }, [api, agent]);
  const savePrompt = async () => {
    if (!workspace) return;
    setBusy(true);
    setNotice("");
    try {
      const {version} = await api.saveWorkspacePrompt(agent, prompt, workspace.version);
      setWorkspace({...workspace, version, content: prompt});
      setNotice("工作规范已保存，下次模型请求生效。");
    } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const save = async () => {
    setBusy(true);
    setNotice("");
    try {
      const value = await api.updateMemberWorkspace(agent,
        {reasoning_effort: effort, revision: current?.revision ?? 0});
      setCurrent(value);
      setEffort(value.reasoning_effort ?? "default");
      setNotice("已保存；后续运行生效，旧运行不得混用新配置。");
    } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  return <div className="settings-panel">
    <details className="text-sm text-muted-foreground">
      <summary className="cursor-pointer">个人提示词 · Agent 仓库只读</summary>
      <p className="mt-2 whitespace-pre-wrap">{current?.personal_prompt || "未设置"}</p>
    </details>
    <label className="block">工作区提示词 · 当前会话工作规范 {workspace && `v${workspace.version}`}
      <textarea aria-label={`${agent} 成员工作区提示词`} value={prompt}
        placeholder="描述当前阶段的工作方法、协作边界与验收标准…" maxLength={10000} rows={4}
        onChange={event => setPrompt(event.target.value)} disabled={!workspace || busy}
        className="prompt-editor mt-2" />
    </label>
    {workspace && <div className="rounded-md border border-border bg-muted/40 p-3 text-sm">
      <p className="mb-1 text-xs text-muted-foreground">系统固定追加 · 用 /commander_permission 管理</p>
      <p className="whitespace-pre-wrap">{workspace.fixed}</p>
    </div>}
    <button type="button" disabled={!workspace || workspace.content === prompt || busy}
      onClick={() => void savePrompt()} className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-50">保存工作规范</button>
    <label className="block">思考程度
      <select aria-label={`${agent} 思考程度`} value={effort}
        onChange={event => setEffort(event.target.value)} disabled={!current?.writable || busy}
        className="ml-2 border border-border bg-background p-1">
        {(current?.reasoning_options ?? ["default"]).map(value => <option key={value} value={value}>{effortLabel(value, current?.model_reasoning_effort)}</option>)}
      </select>
    </label>
    {current?.reasoning_options?.length === 1 && <p className="text-muted-foreground">当前模型尚未确认支持手动思考档位，仅可使用模型默认；不会静默忽略不支持的设置。</p>}
    <div className="flex gap-2">
      <button type="button" disabled={!current?.writable || busy} onClick={() => void save()} className="border border-border px-2 py-1">保存思考程度</button>
    </div>
    {!current?.writable && current && <p role="alert">{current.writable_message ?? "当前配置不可编辑"}</p>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}
