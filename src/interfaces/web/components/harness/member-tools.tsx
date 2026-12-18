"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { conversationApi, memberToolSaveRejected, type MemberTools } from "@/lib/harness-api";
import { ToolRows } from "./tool-rows";
import { Button } from "@/components/ui/button";

export function MemberToolsPanel({agent, sessionId}: {agent: string; sessionId: string}) {
  return <MemberToolsEditor key={JSON.stringify([sessionId, agent])} agent={agent} sessionId={sessionId} />;
}

function MemberToolsEditor({agent, sessionId}: {agent: string; sessionId: string}) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{projection: MemberTools} | {error: string} | null>(null);
  const [draft, setDraft] = useState<string[] | null>(null);
  const [skills, setSkills] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{text: string; error?: boolean} | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    const request = new AbortController();
    active.current = request;
    void conversationApi(sessionId).memberTools(agent, request.signal).then((projection) => {
      if (!request.signal.aborted) setResult({projection});
    }).catch((reason: unknown) => {
      if (!request.signal.aborted) setResult({error: reason instanceof Error ? reason.message : String(reason)});
    });
    return () => {
      request.abort();
      active.current = null;
    };
  }, [agent, sessionId, attempt]);

  async function save(projection: MemberTools, patch: {tools: string[]} | {skills: string[] | null}) {
    const signal = active.current?.signal;
    if (projection.writable !== true || projection.availability !== "configured" || saving || !signal || signal.aborted) return;
    const api = conversationApi(sessionId);
    setSaving(true);
    setNotice(null);
    try {
      const saved = "tools" in patch ? await api.updateMemberTools(agent, patch.tools, signal)
        : await api.updateMemberSkills(agent, patch.skills, projection.revision, signal);
      if (signal.aborted) return;
      setResult({projection: saved});
      setNotice({text: "tools" in patch ? "成员工具选择已保存。" : "当前会话的技能配置已保存。"});
    } catch (reason) {
      if (signal.aborted) return;
      if (memberToolSaveRejected(reason)) {
        setNotice({error: true, text: `保存被拒绝，已保留原值：${String(reason)}`});
      } else {
        setNotice({error: true, text: "无法确认保存结果，正在重新读取；不会自动重试保存。"});
        try {
          const current = await api.memberTools(agent, signal);
          if (signal.aborted) return;
          setResult({projection: current});
          setNotice({error: true, text: "保存结果未确认，已重新读取当前权限；未重试保存。"});
        } catch (readError) {
          if (!signal.aborted) {
            setNotice({error: true, text: "保存结果未确认，重新读取失败；未重试保存。"});
            setResult({error: String(readError)});
          }
        }
      }
    } finally {
      if (!signal.aborted) {
        if ("tools" in patch) setDraft(null);
        else setSkills(null);
        setSaving(false);
      }
    }
  }

  const projection = result && "projection" in result ? result.projection : null;
  const choices = projection?.available_skills ?? [];
  const locked = !projection?.writable || saving;
  return (
    <section aria-label="成员可用工具" className="mt-4 space-y-2 border-t border-border pt-4 text-xs">
      <h3 className="font-semibold">可用工具</h3>
      {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-rose-300" : "text-muted-foreground"}>{notice.text}</p>}
      {!result ? <p role="status" className="text-muted-foreground">正在读取成员可用工具…</p>
        : "error" in result ? <>
          <p role="alert" className="text-rose-300">无法读取成员可用工具：{result.error}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => {
            setResult(null);
            setNotice(null);
            retry((previous) => previous + 1);
          }}>重试读取</Button>
        </> : <MemberToolProjectionView projection={result.projection} draft={draft} setDraft={setDraft}
          saving={saving} onSave={(member, tools) => save(member, {tools})} />}
      {projection?.skills && <div className="space-y-2 border-t border-border pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3>Skills <span className="text-xs font-normal text-muted-foreground">{projection.skills_inherited ? "继承默认值" : "会话自定义"}</span></h3>
          <Link className="text-primary hover:underline" href={`/settings/?session=${encodeURIComponent(sessionId)}#agents`}>前往 Harness 管理 → Agents 仓库</Link>
        </div>
        <p className="text-muted-foreground wrap-anywhere">当前生效：{projection.skills.join("、") || "无"}</p>
        {choices.length ? <ToolRows catalog={choices.map(name => ({name, required: false, description: ""}))}
          selected={skills ?? projection.skills} allowed={choices} disabled={locked} onChange={setSkills} />
          : <p className="text-muted-foreground">请先在 Agents 仓库为该成员配置默认技能。</p>}
        {(choices.length > 0 || projection.skills_inherited === false) && <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={locked || !skills}
            onClick={() => void save(projection, {skills})}>保存本会话技能</Button>
          <Button type="button" size="sm" variant="outline" disabled={locked || projection.skills_inherited}
            onClick={() => void save(projection, {skills: null})}>恢复默认</Button>
        </div>}
      </div>}
    </section>
  );
}

function MemberToolProjectionView({projection, draft, setDraft, saving, onSave}: {
  projection: MemberTools;
  draft: string[] | null;
  setDraft: (draft: string[]) => void;
  saving: boolean;
  onSave: (projection: MemberTools, tools: string[]) => Promise<void>;
}) {
  if (projection.availability === "offline") {
    return <p role="status" className="text-muted-foreground">当前运行离线，无法提供成员可用工具清单。</p>;
  }
  const {tools, available_tools, core_tools, unsupported_tools = [], restricted_tools = []} = projection;
  const fixed = new Set([...core_tools, ...(projection.required_tools ?? [])]);
  // 已关闭但仍在 available_tools 中的选项允许重新开启。
  const excluded = new Set([...fixed, ...unsupported_tools, ...restricted_tools]);
  const options = [...new Set(available_tools)].filter((name) => !excluded.has(name));
  const additional = tools.filter((name) => !options.includes(name) && !excluded.has(name));
  const writable = projection.writable === true && projection.availability === "configured";
  const selected = draft ?? tools;
  const changed = options.some((name) => selected.includes(name) !== tools.includes(name));

  return (
    <>
      <p className="text-muted-foreground">{writable ? "仅修改此会话内该成员的可选工具；可选项以该 Agent 当前版本的默认工具为准，新增请到 Harness 管理 → Agents 仓库。会话权限只决定调用时是否放行，不会从清单移除工具。" : "仅查看当前权限，暂不能在此修改。"}</p>
      <ToolRows catalog={[...fixed, ...options].map(name => ({
        name, required: fixed.has(name), description: projection.tool_catalog?.find(entry => entry.name === name)?.description ?? "",
      }))} allowed={options} selected={selected} disabled={!writable || saving} onChange={setDraft} />
      {!options.length && <p className="text-muted-foreground">没有可选工具。</p>}
      {writable && options.length > 0 && <Button type="button" variant="outline" size="sm" disabled={saving || !changed}
        onClick={() => void onSave(projection, [...new Set([...options.filter((name) => selected.includes(name)), ...additional])])}>
        {saving ? "处理中…" : "保存工具选择"}
      </Button>}
      <dl className="space-y-1.5">
        <ToolNames label="当前已生效（不是可选项）" names={additional} />
        <ToolNames label="当前运行时不支持" names={unsupported_tools.filter((name) => !fixed.has(name))} />
      </dl>
    </>
  );
}

function ToolNames({label, names}: {label: string; names: string[]}) {
  if (!names.length) return null;
  return <div>
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="break-all font-mono">{[...new Set(names)].join("、")}</dd>
  </div>;
}
