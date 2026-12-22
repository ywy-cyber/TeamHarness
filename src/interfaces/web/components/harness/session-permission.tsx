"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  conversationApi,
  type SessionPermission,
} from "@/lib/harness-api";

/** 三档的固定中文标签；表外档位原样显示，不猜名字。 */
const MODE_LABELS: Record<string, string> = {
  "read-only": "只读",
  "invalid": "配置无效，禁止对话",
  "workspace-write": "工作区可写",
  "full-access": "完全访问",
};

export function modeLabel(mode: string) {
  return MODE_LABELS[mode] ?? mode;
}

export function SessionPermissionDialog({sessionId, workspace, onClose, deleteControl}: {
  deleteControl?: React.ReactNode;
  sessionId: string; workspace?: string | null; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [permission, setPermission] = useState<SessionPermission | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [concurrency, setConcurrency] = useState(3);

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void conversationApi(sessionId).permission(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setPermission(result);
      if (typeof result.concurrency === "number") setConcurrency(result.concurrency);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(String(reason));
    });
    return () => controller.abort();
  }, [sessionId, retry]);

  async function saveConcurrency() {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await conversationApi(sessionId).setConcurrency(concurrency);
      setPermission(result);
      if (typeof result.concurrency === "number") setConcurrency(result.concurrency);
    } catch (reason) {
      setError(`保存并发上限失败：${String(reason)}`);
      setRetry((value) => value + 1);
    } finally {
      setSaving(false);
    }
  }

  async function save(mode: string) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      setPermission(await conversationApi(sessionId).setMode(mode));
    } catch (reason) {
      setPermission(null);
      setError(`保存结果未确认，请重新读取当前权限。 ${String(reason)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="session-permission-title"
      onCancel={(event) => { if (saving) event.preventDefault(); }}
      className="settings-dialog">
      <div className="settings-dialog-header">
        <h2 id="session-permission-title">会话设置</h2>
        <div className="flex flex-wrap items-center gap-2">
          {!saving && deleteControl}
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => dialog.current?.close()}>关闭</Button>
        </div>
      </div>
      {permission ? (
        <>
          <section aria-label="工作区" className="settings-panel text-xs">
            <h3>工作区</h3>
            <p className="break-all font-mono text-[13px] leading-5 text-primary">{workspace?.trim() || "未返回会话工作区路径"}</p>
            <p className="text-muted-foreground">成员的工作规范、思考程度和可用工具在 Agent 卡片里修改。</p>
          </section>
          {permission.concurrency !== undefined ? (
            <section className="settings-panel">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3>并发上限 <span role="status" className="ml-1 text-xs font-normal text-muted-foreground">当前 {permission.concurrency} · 范围 {permission.concurrency_range?.[0] ?? 1}–{permission.concurrency_range?.[1] ?? 8}</span></h3>
                <div className="flex items-center gap-2">
                  <input aria-label="并发上限" type="number" min={permission.concurrency_range?.[0] ?? 1}
                    max={permission.concurrency_range?.[1] ?? 8} value={concurrency}
                    disabled={saving} onChange={(event) => setConcurrency(Number(event.target.value))}
                    className="w-20 border border-border bg-background px-2 py-1" />
                  <Button type="button" size="sm" disabled={saving || !Number.isInteger(concurrency) ||
                    concurrency < 1 || concurrency > 8 || concurrency === permission.concurrency}
                    onClick={() => void saveConcurrency()}>
                    {saving ? "正在保存…" : "保存并发上限"}
                  </Button>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">超过上限的成员会排队等待执行。</p>
            </section>
          ) : null}
          <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3>执行权限</h3>
            <p role="status" className="text-xs text-muted-foreground">
              当前档位：<span className="text-primary">{modeLabel(permission.mode)}</span>
              {permission.default_mode ? `（缺省 ${modeLabel(permission.default_mode)}）` : ""}
            </p>
          </div>
          {permission.approval_policy && permission.approval_policy !== "not_implemented" && (
            <p className="text-xs text-muted-foreground">审批策略：{permission.approval_policy}</p>
          )}
          <ul aria-label="可用档位" className="space-y-2.5 text-xs leading-5">
            {permission.available_modes.map((option) => {
              const available = option.available === true;
              const current = option.mode === permission.mode;
              return (
                <li key={option.mode} className={`settings-panel ${current ? "border-primary/45 bg-primary/5" : ""}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold">
                      {modeLabel(option.mode)}{current ? "（当前）" : ""}
                    </span>
                    <span className={available ? "text-primary" : "text-muted-foreground"}>
                      {available ? "可用" : "不可用"}
                      {typeof option.tools?.length === "number" ? ` · ${option.tools.length} 个工具` : ""}
                    </span>
                  </div>
                  <p className="break-all text-muted-foreground">
                    {option.reason ?? "后端未说明原因"}
                  </p>
                  {available && !current && (
                    <Button type="button" size="sm" variant="outline" disabled={saving}
                      onClick={() => void save(option.mode)}>
                      {saving ? "正在切换…" : `切换到${modeLabel(option.mode)}`}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          </section>
          <p className="border-t border-border pt-4 text-xs leading-5 text-muted-foreground">
            切换权限会中止当前派发，不会自动为成员添加工具。仅对可信任务启用完全访问。
          </p>
        </>
      ) : !error && <p role="status" className="text-xs">正在加载会话权限…</p>}
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      {!permission && error && <Button type="button" size="sm" variant="outline" onClick={() => {
        setError("");
        setRetry((attempt) => attempt + 1);
      }}>重新加载</Button>}
    </dialog>
  );
}
