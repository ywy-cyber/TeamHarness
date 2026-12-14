"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  conversationApi,
  type PermissionModeOption,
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

/** 旧契约是字符串数组；只有出现对象条目才算新契约。 */
export function permissionOptions(permission: SessionPermission): PermissionModeOption[] | null {
  const entries = permission.available_modes;
  if (!entries.length) return null;
  if (!entries.some((entry) => typeof entry === "object")) return null;
  return entries.map((entry) => typeof entry === "string"
    ? {mode: entry, available: true, reason: "后端未说明该档可用性"}
    : entry);
}

export function SessionPermissionDialog({sessionId, workspace, onClose}: {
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

  const options = permission ? permissionOptions(permission) : null;

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="session-permission-title"
      onCancel={(event) => { if (saving) event.preventDefault(); }}
      className="fixed inset-0 m-auto max-h-[96dvh] w-[min(96vw,100rem)] space-y-4 overflow-auto border border-border bg-card p-6 text-foreground backdrop:bg-black/65">
      <div className="flex items-center justify-between gap-3">
        <h2 id="session-permission-title" className="text-sm font-semibold">会话设置（当前会话）</h2>
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => dialog.current?.close()}>关闭</Button>
      </div>
      {permission ? (options ? (
        <>
          <section aria-label="工作区" className="space-y-1 border border-border p-2 text-xs">
            <h3 className="font-semibold">工作区</h3>
            <p className="break-all font-mono">{workspace?.trim() || "旧接口未返回会话工作区路径"}</p>
            <p className="text-muted-foreground">成员的个人提示词、思考程度和可用工具在 Agent 卡片里修改。</p>
          </section>
          <p role="status" className="text-sm">
            当前档位：{modeLabel(permission.mode)}
            {permission.default_mode ? `（缺省 ${modeLabel(permission.default_mode)}）` : ""}
            {permission.granted_tools ? `，授予 ${permission.granted_tools.length} 个工具` : ""}
          </p>
          {permission.approval_policy === "not_implemented" && (
            <p role="note" className="rounded-sm border border-amber-300/40 bg-amber-300/10 p-2 text-xs text-amber-200">
              未实现逐命令审批：exec 仍为白名单（{permission.exec ?? "whitelist"}），不会对单条命令逐次询问。
            </p>
          )}
          {permission.approval_policy && permission.approval_policy !== "not_implemented" && (
            <p className="text-xs text-muted-foreground">审批策略：{permission.approval_policy}</p>
          )}
          {permission.concurrency !== undefined ? (
            <div className="space-y-1 rounded-sm border border-border p-2 text-xs">
              <p role="status">并发上限：{permission.concurrency}（范围 {permission.concurrency_range?.[0] ?? 1}–{permission.concurrency_range?.[1] ?? 8}）</p>
              <p className="text-muted-foreground">成员数超过上限时，多出的成员会排队等待，不会同时运行。</p>
              <div className="flex items-center gap-2">
                <input aria-label="并发上限" type="number" min={permission.concurrency_range?.[0] ?? 1}
                  max={permission.concurrency_range?.[1] ?? 8} value={concurrency}
                  disabled={saving} onChange={(event) => setConcurrency(Number(event.target.value))}
                  className="w-20 border border-border bg-background p-1" />
                <Button type="button" size="sm" disabled={saving || !Number.isInteger(concurrency) ||
                  concurrency < 1 || concurrency > 8 || concurrency === permission.concurrency}
                  onClick={() => void saveConcurrency()}>
                  {saving ? "正在保存…" : "保存并发上限"}
                </Button>
              </div>
            </div>
          ) : null}
          <ul aria-label="可用档位" className="space-y-2 text-xs">
            {options.map((option) => {
              const available = option.available !== false;
              const current = option.mode === permission.mode;
              return (
                <li key={option.mode} className="space-y-1 border border-border p-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">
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
          <p className="text-xs text-muted-foreground">
            工具是否装载由成员配置决定；当前档位只决定统一放行，还是让写入类工具的调用返回拒绝。仅可选择后端确认可用的档位；每次切换都会废止旧派发。工作区可写只按路径限制，不是安全沙箱，不防同用户敌意进程的硬链接或并发替换；完全访问解除文件工具的工作区边界，两者都不自动提供工具或命令能力。
          </p>
          {permission.denied_tools?.length ? (
            <details className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">当前档位未授予的工具（{permission.denied_tools.length}）</summary>
              <dl className="mt-1 space-y-1">
                {permission.denied_tools.map((entry) => (
                  <div key={entry.tool} className="break-all">
                    <dt className="font-mono">{entry.tool}{entry.code ? `（${entry.code}）` : ""}</dt>
                    <dd className="text-muted-foreground">{entry.reason ?? "后端未说明原因"}</dd>
                  </div>
                ))}
              </dl>
            </details>
          ) : null}
        </>
      ) : (
        <>
          <p role="status" className="text-sm">当前档位：{modeLabel(permission.mode)}</p>
          <p className="text-xs text-muted-foreground">服务未提供有效权限契约，不能使用此会话；请更新服务或删除会话。</p>
          {permission.mode === "legacy" &&
            permission.available_modes.some((entry) => entry === "read-only") && (
            <Button type="button" size="sm" disabled={saving} onClick={() => void save("read-only")}>
              {saving ? "正在切换…" : "切换到只读"}
            </Button>
          )}
        </>
      )) : !error && <p role="status" className="text-xs">正在加载会话权限…</p>}
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      {!permission && error && <Button type="button" size="sm" variant="outline" onClick={() => {
        setError("");
        setRetry((attempt) => attempt + 1);
      }}>重新加载</Button>}
    </dialog>
  );
}
