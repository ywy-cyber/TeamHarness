"use client";

import { useEffect, useRef, useState } from "react";
import { conversationApi, memberToolSaveRejected, type MemberTools } from "@/lib/harness-api";
import { Button } from "@/components/ui/button";

export function MemberToolsPanel({agent, sessionId}: {agent: string; sessionId: string}) {
  return <MemberToolsEditor key={JSON.stringify([sessionId, agent])} agent={agent} sessionId={sessionId} />;
}

function MemberToolsEditor({agent, sessionId}: {agent: string; sessionId: string}) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{projection: MemberTools} | {error: string} | null>(null);
  const [draft, setDraft] = useState<string[] | null>(null);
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

  async function save(projection: MemberTools, tools: string[]) {
    const signal = active.current?.signal;
    if (projection.writable !== true || projection.availability !== "configured" || saving || !signal || signal.aborted) return;
    const api = conversationApi(sessionId);
    setSaving(true);
    setNotice(null);
    try {
      const saved = await api.updateMemberTools(agent, tools, signal);
      if (signal.aborted) return;
      setResult({projection: saved});
      setNotice({text: "成员工具权限已保存。"});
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
        setDraft(null);
        setSaving(false);
      }
    }
  }

  return (
    <section aria-label="成员工具权限" className="mt-4 space-y-2 border-t border-border pt-4 text-xs">
      <h3 className="font-semibold">工具权限</h3>
      {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-rose-300" : "text-muted-foreground"}>{notice.text}</p>}
      {!result ? <p role="status" className="text-muted-foreground">正在读取工具权限…</p>
        : "error" in result ? <>
          <p role="alert" className="text-rose-300">无法读取成员工具权限：{result.error}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => {
            setResult(null);
            setNotice(null);
            retry((previous) => previous + 1);
          }}>重试读取</Button>
        </> : <MemberToolProjectionView projection={result.projection} draft={draft} setDraft={setDraft}
          saving={saving} onSave={save} />}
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
    return <p role="status" className="text-muted-foreground">当前运行离线，无法提供成员工具权限清单。</p>;
  }
  const {tools, available_tools, core_tools, unsupported_tools = [], restricted_tools = []} = projection;
  const fixed = new Set(core_tools);
  const excluded = new Set(["bash", ...core_tools, ...unsupported_tools, ...restricted_tools]);
  const options = [...new Set(available_tools)].filter((name) => !excluded.has(name));
  const additional = tools.filter((name) => !options.includes(name) && !excluded.has(name));
  const writable = projection.writable === true && projection.availability === "configured";
  const selected = draft ?? tools;
  const changed = options.some((name) => selected.includes(name) !== tools.includes(name));

  return (
    <>
      <p className="text-muted-foreground">{writable ? "仅修改此会话内该成员的可选工具。" : "仅查看当前权限，暂不能在此修改。"}</p>
      {options.length ? (
        <fieldset disabled={!writable || saving} className="space-y-1">
          <legend className="mb-1 text-muted-foreground">可选工具（当前授权）</legend>
          {options.map((name) => <label key={name} className="flex items-center gap-2">
            <input type="checkbox" checked={selected.includes(name)} onChange={(event) => {
              if (!writable || saving) return;
              setDraft(event.target.checked ? [...selected, name] : selected.filter((tool) => tool !== name));
            }} />
            <span className="break-all font-mono">{name}</span>
          </label>)}
        </fieldset>
      ) : <p className="text-muted-foreground">没有可选工具。</p>}
      {writable && options.length > 0 && <Button type="button" variant="outline" size="sm" disabled={saving || !changed}
        onClick={() => void onSave(projection, [...new Set([...options.filter((name) => selected.includes(name)), ...additional])])}>
        {saving ? "处理中…" : "保存工具权限"}
      </Button>}
      <dl className="space-y-1.5">
        <ToolNames label="固定协作工具（无需选择）" names={core_tools} />
        <ToolNames label="当前已生效（不是可选项）" names={additional} />
        <ToolNames label="当前运行时不支持" names={unsupported_tools.filter((name) => !fixed.has(name))} />
        <ToolNames label="会话权限禁止" names={restricted_tools.filter((name) => !fixed.has(name))} />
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
