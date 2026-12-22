import type { StreamEntry, TranscriptEntry } from "@/lib/harness-api";

export const labels = {
  chat: "聊天", private: "私信用户",
  request: "请求", feedback: "反馈", proposal: "建议", decision: "决定", update: "进展", question: "问题",
};

type Report = {type: keyof typeof labels; subject?: string; text: string; references?: string[]; evidence?: string[]};

export function parseReport(body: string): Report | null {
  if (!body?.trimStart().startsWith("{")) return null;
  try {
    const value = JSON.parse(body);
    if (typeof value.type !== "string" || !Object.hasOwn(labels, value.type) || typeof value.text !== "string" || !value.text.trim() ||
      (value.subject !== undefined && typeof value.subject !== "string") ||
      Object.keys(value).some(key => !["type", "subject", "text", "references", "evidence"].includes(key))) return null;
    for (const list of [value.references, value.evidence]) {
      if (list !== undefined && (!Array.isArray(list) || !list.every(item => typeof item === "string"))) return null;
    }
    return value;
  } catch { return null; }
}

export const messageCategories = ["用户消息", "点对点消息", "暂停消息", "其他进展消息", "私信消息", "聊天消息"] as const;
export type MessageCategory = typeof messageCategories[number];

export const agentMessages = ["用户消息", "收到点对点", "发出点对点", "暂停消息", "其他进展消息", "私信消息", "聊天消息"] as const;
export const agentProcesses = ["模型思考", "AI 回复原文", "工具调用", "同步结果", "异步排队", "异步结果", "工具失败", "工具跳过", "供应商错误"] as const;

export function agentMessageCategory(entry: TranscriptEntry, agent: string): typeof agentMessages[number] {
  if (["direct", "reply", "direct_exchange"].includes(entry.kind)) {
    return entry.from === agent ? "发出点对点" : "收到点对点";
  }
  return sharedCategory(entry.kind, entry.text, entry.external_id) ?? "聊天消息";
}

export function processCategory(entry: TranscriptEntry): typeof agentProcesses[number] {
  if (entry.kind === "thinking") return "模型思考";
  if (entry.kind === "provider_error") return "供应商错误";
  if (entry.kind === "tool") return "工具调用";
  if (entry.kind !== "tool_result") return "AI 回复原文";
  if (entry.status === "error") return "工具失败";
  if (entry.status === "skipped") return "工具跳过";
  if (entry.status === "queued") return "异步排队";
  return entry.job_id ? "异步结果" : "同步结果";
}

export function messageCategory(entry: StreamEntry): MessageCategory | null {
  if (entry.kind === "direct_exchange") return "点对点消息";
  const message = entry.payload?.message;
  return sharedCategory(entry.kind, message?.body ?? entry.payload?.body ?? entry.summary, message?.external_id);
}

function sharedCategory(kind: string, body: string, externalId?: string | null) {
  if (kind === "user") return "用户消息";
  if (kind === "private_user") return "私信消息";
  if (!["speech", "team_broadcast", "chat"].includes(kind)) return null;
  if (externalId?.startsWith("stop:")) return "暂停消息";
  const report = parseReport(body);
  if (report?.type === "private") return "私信消息";
  return !report || report.type === "chat" ? "聊天消息" : "其他进展消息";
}
