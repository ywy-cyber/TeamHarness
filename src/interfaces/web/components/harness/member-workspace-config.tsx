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
  const [effort, setEffort] = useState("default");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api.memberTools(agent, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setCurrent(value);
      setPrompt(value.personal_prompt ?? "");
      setEffort(value.reasoning_effort ?? "default");
    }).catch(error => { if (!controller.signal.aborted) setNotice(String(error)); });
    return () => controller.abort();
  }, [api, agent]);
  const save = async (inherit = false) => {
    setBusy(true);
    setNotice("");
    try {
      const value = await api.updateMemberWorkspace(agent, inherit
        ? {personal_prompt: null, reasoning_effort: null, revision: current?.revision ?? 0}
        : {personal_prompt: prompt, reasoning_effort: effort, revision: current?.revision ?? 0});
      setCurrent(value);
      setPrompt(value.personal_prompt ?? "");
      setEffort(value.reasoning_effort ?? "default");
      setNotice("已保存；后续运行生效，旧运行不得混用新配置。");
    } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  return <div className="settings-panel">
    <p className="text-xs text-muted-foreground">提示词来源：{current?.personal_prompt_inherited ? "继承 Agent 库" : current ? "当前会话覆盖" : "加载中"}</p>
    <label className="block">成员工作区提示词
      <textarea aria-label={`${agent} 成员工作区提示词`} value={prompt}
        onChange={event => setPrompt(event.target.value)} disabled={!current?.writable || busy}
        className="prompt-editor mt-2" />
    </label>
    <label className="block">思考程度
      <select aria-label={`${agent} 思考程度`} value={effort}
        onChange={event => setEffort(event.target.value)} disabled={!current?.writable || busy}
        className="ml-2 border border-border bg-background p-1">
        {(current?.reasoning_options ?? ["default"]).map(value => <option key={value} value={value}>{effortLabel(value, current?.model_reasoning_effort)}</option>)}
      </select>
    </label>
    {current?.reasoning_options?.length === 1 && <p className="text-muted-foreground">当前模型尚未确认支持手动思考档位，仅可使用模型默认；不会静默忽略不支持的设置。</p>}
    <div className="flex gap-2">
      <button type="button" disabled={!current?.writable || busy} onClick={() => void save()} className="border border-border px-2 py-1">保存 {agent} 配置</button>
      <button type="button" disabled={!current?.writable || busy} onClick={() => void save(true)} className="border border-border px-2 py-1">恢复继承与模型默认</button>
    </div>
    {!current?.writable && current && <p role="alert">{current.writable_message ?? "当前配置不可编辑"}</p>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}
