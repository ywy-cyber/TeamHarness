"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { MessagesSquare } from "lucide-react";

import { Button } from "@/components/ui/button";
import {MemberWorkspaceConfig} from "./member-workspace-config";
import {
  conversationApi,
  type ConversationConfig,
  type ConversationConfigFile,
  type MemberRole,
} from "@/lib/harness-api";

const PROMPT_DIR = ".teamharness/workspace-prompts";
const MISSING_FILE = "该成员暂无提示词文件（后端未创建）";

/**
 * 右栏工具条上的「会话配置」入口：只作用于当前会话，纯只读展示。
 * 版本绑定属于 harness 层「Agents 管理」，会话层不展示、不处理。
 */
export function SessionAdminControl({sessionId, participants, workspace}: {
  sessionId: string;
  participants?: string[];
  /** 会话绑定工作区（`GET /v2/conversations` 的 `workspace`）；旧服务没有该字段。 */
  workspace?: string | null;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Button type="button" variant="outline" size="sm" title="会话配置（仅作用于当前会话）"
      className="gap-1.5" disabled={!participants?.length} onClick={() => setOpen(true)}>
      <MessagesSquare className="size-3.5" aria-hidden="true" />
      会话配置
    </Button>
    {open && <SessionAdminDialog sessionId={sessionId} participants={participants ?? []}
      workspace={workspace} onClose={() => setOpen(false)} />}
  </>;
}

interface MemberView {
  agent: string;
  role?: MemberRole;
  error?: string;
}

type PromptFailure = {error?: string; message?: string} | string;

const FILE_REASON_LABELS: Record<string, string> = {
  none: MISSING_FILE,
  instructions: "工作区提示词文件不可用",
  context_limit: "工作区提示词超出上下文限制",
  tool_permission: "当前权限档位不允许读取工作区文件",
  prompt_target_missing: MISSING_FILE,
  output_limit: "工作区提示词文件超过读取上限",
  path: "提示词文件路径不合法",
};

function failureText(failure: PromptFailure | undefined) {
  if (failure === undefined) return "后端未说明原因";
  if (typeof failure === "string") return failure || "后端未说明原因";
  const code = failure.error ?? "instructions";
  const label = FILE_REASON_LABELS[code] ?? code;
  return failure.message ? `${label}：${failure.message}` : label;
}

function fileStatus(file: ConversationConfigFile, failure: PromptFailure | undefined) {
  if (file.available === false) {
    return failureText(failure ?? {error: file.reason ?? undefined, message: file.message ?? undefined});
  }
  return `可读取 · ${file.chars ?? "?"} 字符`;
}

/** 合约里的标准相对路径；后端没给文件名时用它说明文件应该在哪。 */
const expectedPromptPath = (agent: string) => `${PROMPT_DIR}/${agent}.md`;

/** 后端返回了文件名就用它；确实没有时给出合约路径并标记未创建。 */
function promptPathOf(agent: string, declared: string | null | undefined, file: ConversationConfigFile | undefined) {
  const candidate = declared?.trim() || file?.filename?.trim();
  return candidate ? {path: candidate, declared: true} : {path: expectedPromptPath(agent), declared: false};
}

/** 成员（roster）在前，配置里多出来的 Agent 追加在后，按首次出现去重。 */
function agentOrder(participants: string[], config: ConversationConfig | null) {
  const seen = new Set<string>();
  const order: string[] = [];
  for (const agent of [
    ...participants,
    ...(config?.agents ?? []),
    ...(config?.files ?? []).map((file) => file.agent),
  ]) {
    if (agent && !seen.has(agent)) {
      seen.add(agent);
      order.push(agent);
    }
  }
  return order;
}

function PromptContent({file, text}: {file?: ConversationConfigFile; text?: string}) {
  if (typeof text === "string") {
    return text ? (
      <details>
        <summary className="cursor-pointer text-muted-foreground">展开（{text.length} 字符）</summary>
        <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono">{text}</pre>
      </details>
    ) : <span className="text-muted-foreground">文件为空（0 字符）</span>;
  }
  return <span className="text-muted-foreground">
    {!file ? MISSING_FILE : file.available === false ? "内容不可读（原因见下方可用性）" : "后端未返回该文件内容"}
  </span>;
}

function SessionAdminDialog({sessionId, participants, workspace, onClose}: {
  sessionId: string;
  participants: string[];
  workspace?: string | null;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const api = useMemo(() => conversationApi(sessionId), [sessionId]);
  const [roles, setRoles] = useState<MemberView[] | null>(null);
  const [config, setConfig] = useState<ConversationConfig | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [retry, setRetry] = useState(0);
  const memberKey = participants.join("\u0000");

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // 两块读取互不牵连：配置失败只降级配置块，成员绑定仅作旧服务兜底。
    void api.config(controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        setConfig(result);
        setConfigLoaded(true);
      }
    }).catch(() => {
      // 旧服务（404）、形状不符或任何非 2xx：保持降级文案，不报错、不白屏。
      if (!controller.signal.aborted) {
        setConfig(null);
        setConfigLoaded(true);
      }
    });
    void Promise.all(memberKey ? memberKey.split("\u0000").map((agent) =>
      api.memberRole(agent, controller.signal).then((role): MemberView => ({agent, role}))
        .catch((reason: unknown): MemberView => ({
          agent,
          error: reason instanceof Error ? reason.message : String(reason),
        }))) : []).then((result) => {
      if (!controller.signal.aborted) setRoles(result);
    });
    return () => controller.abort();
  }, [api, memberKey, retry]);

  const order = agentOrder(participants, config);
  const fileOf = (agent: string) => config?.files?.find((file) => file.agent === agent);
  const textOf = (agent: string) => config?.workspace_prompt_text?.[agent];
  const failureOf = (agent: string) => config?.workspace_prompt_errors?.[agent];
  const roleOf = (agent: string) => roles?.find((entry) => entry.agent === agent);
  const workspacePath = config?.workspace?.trim() || workspace?.trim() || "";

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="session-admin-title"
      className="fixed inset-0 m-auto max-h-[85dvh] w-[min(96vw,68rem)] space-y-4 overflow-auto border border-border bg-card p-5 text-foreground backdrop:bg-black/65">
      <div className="flex items-center justify-between gap-3">
        <h2 id="session-admin-title" className="text-sm font-semibold">会话配置（当前会话）</h2>
        <Button type="button" size="sm" variant="ghost" onClick={() => dialog.current?.close()}>关闭</Button>
      </div>

      <section aria-label="工作区" className="space-y-1.5 border border-border p-2 text-xs">
        <h3 className="text-sm font-semibold">工作区</h3>
        {workspacePath ? (
          <p className="break-all font-mono">{workspacePath}</p>
        ) : (
          <p className="text-muted-foreground">旧接口未返回会话工作区路径。</p>
        )}
        <p className="text-muted-foreground">
          会话建立时绑定工作区。成员个人提示词来自 Agent 库；工作区角色文件目前不支持绑定。
        </p>
      </section>

      <section aria-label="成员工作区配置" className="space-y-2 text-xs">
        <h3 className="text-sm font-semibold">成员工作区配置</h3>
        {config && (
          <p className="text-muted-foreground">
            配置来源：{config.source === "agent_library" ? "Agent 库" : config.source === "explicit" ? "显式配置" : config.source ?? "未知"}
            {config.consistent === false ? " · 会话成员与 roster 不一致" : config.consistent === true ? " · 成员一致" : ""}
          </p>
        )}
        {order.map((agent) => {
          const file = fileOf(agent);
          const roleEntry = roleOf(agent);
          const declared = config?.workspace_prompt?.[agent] ?? roleEntry?.role?.workspace_prompt ?? undefined;
          const prompt = promptPathOf(agent, declared, file);
          return (
            <div key={`workspace-${agent}`} className="space-y-1 border border-border p-2">
              <div className="font-semibold">{agent}</div>
              {config?.source === "agent_library" && file?.available ? (
                <MemberWorkspaceConfig sessionId={sessionId} agent={agent} />
              ) : config?.source === "agent_library" ? (
                <dl className="space-y-1">
                  <dt className="text-muted-foreground">提示词来源</dt>
                  <dd>Agent 库 · {agent}（运行时固定当前版本）</dd>
                  <dt className="text-muted-foreground">当前生效内容</dt>
                  <dd className="whitespace-pre-wrap break-words">{file?.available
                    ? config.personal_prompt_text?.[agent] ?? "提示词正文未返回"
                    : "配置无效，禁止运行"}</dd>
                  <dt className="text-muted-foreground">可用性</dt>
                  <dd>{file?.available ? "可用" : file?.message ?? "配置无效，禁止运行"}</dd>
                </dl>
              ) : config ? (
                <dl className="space-y-1">
                  <div>
                    <dt className="text-muted-foreground">文件路径</dt>
                    <dd className={`break-all font-mono ${prompt.declared ? "" : "text-muted-foreground"}`}>
                      {prompt.path}{prompt.declared ? "" : "（预期路径）"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">当前生效内容</dt>
                    <dd><PromptContent file={file} text={textOf(agent)} /></dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">可用性</dt>
                    <dd className={file?.available === false ? "text-muted-foreground" : "text-primary"}>
                      {file ? fileStatus(file, failureOf(agent)) : MISSING_FILE}
                    </dd>
                  </div>
                </dl>
              ) : !configLoaded ? <p role="status" className="text-muted-foreground">正在读取会话配置…</p>
                : roleEntry ? (
                  roleEntry.error || !roleEntry.role ? (
                    <p role="alert" className="text-rose-300">成员设置读取失败：{roleEntry.error ?? "无数据"}</p>
                  ) : (
                    <dl className="space-y-1">
                      <div>
                        <dt className="text-muted-foreground">文件路径</dt>
                        <dd className={`break-all font-mono ${prompt.declared ? "" : "text-muted-foreground"}`}>
                          {prompt.path}{prompt.declared ? "" : "（预期路径）"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">当前生效内容</dt>
                        <dd className="text-muted-foreground">
                          {prompt.declared ? "旧接口不提供提示词正文" : MISSING_FILE}
                        </dd>
                      </div>
                    </dl>
                  )
                ) : !roles ? <p role="status" className="text-muted-foreground">正在读取成员设置…</p>
                  : <dl className="space-y-1">
                    <div>
                      <dt className="text-muted-foreground">文件路径</dt>
                      <dd className="break-all font-mono text-muted-foreground">
                        {prompt.path}（预期路径）
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">当前生效内容</dt>
                      <dd className="text-muted-foreground">{MISSING_FILE}</dd>
                    </div>
                  </dl>}
            </div>
          );
        })}
        {!order.length && <p className="text-muted-foreground">会话暂无成员。</p>}
        {!configLoaded && !order.length && <p role="status" className="text-muted-foreground">正在读取会话配置…</p>}
      </section>

      {roles?.some((entry) => entry.error) && (
        <Button type="button" size="sm" variant="outline" onClick={() => {
          setRoles(null);
          setConfig(null);
          setConfigLoaded(false);
          setRetry((attempt) => attempt + 1);
        }}>重新读取</Button>
      )}
    </dialog>
  );
}
