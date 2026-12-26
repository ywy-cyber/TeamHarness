export interface MessagePoint {
  id: string;
  text: string;
}

export interface DirectMessage {
  goal_ids?: string[];
  id: string;
  seq?: number;
  external_id?: string | null;
  kind: string;
  source: string;
  targets: string[];
  created_at: number;
  reply_to?: string | null;
  points?: MessagePoint[];
  body: string;
}

export interface StreamEntry {
  seq: number;
  ref_id?: string;
  kind: string;
  source?: string;
  at: number;
  summary: string;
  payload?: {
    help?: string;
    message_id?: string;
    message?: Pick<Partial<DirectMessage>, "id" | "body" | "targets" | "points" | "reply_to" | "external_id">;
    /** 旧形状把 targets 放在 payload 顶层；新形状在 payload.message 里。 */
    targets?: string[];
    /** 点对点（direct_exchange）的读投影把正文放在顶层，供前端生成摘要。 */
    body?: string;
  };
}

export interface AgentState {
  active_tool?: string | null;
  agent: string;
  state: string;
  chat_cursor: number;
  inbox_cursor: number;
  can_run?: boolean;
  blocked?: boolean;
  compaction?: {enabled: boolean; checkpoints: number; last_at: string | null; last_auto_at?: number | null; busy?: boolean};
  context_budget?: {window: number; max_output: number};
  system_prompt_version?: {pinned: number | null; latest: number};
}

// 契约的权威定义在 contracts/*.schema.json，类型由 scripts/generate-contract-types.mjs 生成。
// 这里只做「读侧兼容视图」：旧记录缺 personal_prompt 时仍能降级显示，但不重新定义字段清单。
import type {
  AgentDraft as AgentDraftContract,
  AgentModel,
  AgentRef,
  AgentVersion as AgentVersionContract,
  Conversation,
  SessionPreset,
} from "./contracts.generated";

export type {AgentRef, Conversation};
export type AgentDraft = AgentDraftContract & {skills?: string[]};
export type {SessionPreset};

/** 契约里的 model 是必填对象；读侧一律按可选处理以兼容旧记录。 */
export type AgentModelSettings = Partial<AgentModel>;
/** 旧记录只有 {id,version,profile,prompt}；personal_prompt 允许缺省。 */
export type AgentVersionView = Omit<AgentVersionContract, "personal_prompt" | "model"> & {
  skills?: string[];
  personal_prompt?: string;
  prompt?: string;
  model?: AgentModelSettings | null;
};
export type AgentVersion = AgentVersionView;
export type AgentLibrary = {versions: AgentVersionView[]; profiles: string[]};
export type AgentPreset = SessionPreset;

/** Agent 视角的聊天记录：它看到的共享流 + 它发出的消息 + 最近一轮思考。 */
export interface TranscriptEntry {
  external_id?: string | null;
  message_id?: string;
  frame?: number;
  position?: number;
  id?: string;
  at?: number;
  points?: MessagePoint[];
  reply_to?: string | null;
  kind: string;
  seq?: number;
  from?: string | null;
  to?: string[];
  name?: string;
  call_ref?: number;
  job_id?: string;
  status?: "ok" | "error" | "skipped" | "queued";
  text: string;
}
export interface AgentTranscript {
  agent: string;
  session: string | null;
  cursors: {chat: number; inbox: number; broadcast: number};
  conversation: TranscriptEntry[];
  last_run: TranscriptEntry[];
  runs?: TranscriptRun[];
  older_cursor?: string | null;
}
type TranscriptRun = {dispatch: number; entries: TranscriptEntry[]};
export type AgentTranscriptPage = {agent: string; runs: TranscriptRun[]; older_cursor: string | null; conversation?: TranscriptEntry[]};

export const isAgentTranscript = (value: unknown): value is AgentTranscript => {
  const transcript = value as AgentTranscript | null;
  return !!transcript && typeof transcript === "object" && typeof transcript.agent === "string" &&
    Array.isArray(transcript.conversation) && Array.isArray(transcript.last_run);
};

/** Harness 层配置：system prompt 与模型供应商（凭据只给引用名）。 */
export type ProviderApi = AgentModel["api"];
export interface HarnessProfileView {
  provider?: string;
  context_window?: number;
  max_output?: number;
  name: string;
  provider_id?: string;
  model?: string;
  network?: boolean;
  base_url?: string;
  api?: ProviderApi;
  credential_ref?: string;
  key_present?: boolean;
  /** 模型绑定的默认思考强度；成员会话配置未覆盖时使用。 */
  reasoning_effort?: string;
  reasoning_options?: string[];
}
export interface HarnessModelDraft {
  name: string; model: string; context_window: number; max_output: number; reasoning_effort: string;
}
export interface HarnessProfileDraft {
  name: string; provider_id: string; base_url: string; api: ProviderApi; network: boolean; key: string; models: HarnessModelDraft[];
}
export type ToolEntry = import("./contracts.generated").MemberTool;
export interface HarnessConfig {
  tool_catalog: ToolEntry[];
  config_file: string | null;
  revision?: string;
  system_prompt: {prompt: string; source: string; version: number; editable: boolean};
  profiles: HarnessProfileView[];
  /** 可注册工具全集；旧服务没有该字段。 */
  available_tools?: string[];
  active: string | null;
  agent_colors?: import("./agent-theme").AgentColors;
  skills?: {root: string | null; configured: boolean; ready: boolean; invalid: string[];
    items: {name: string; description: string}[]};
}
export function harnessApi() {
  return {
    read: (signal: AbortSignal) => request<HarnessConfig>("v2/harness", {signal, cache: "no-store"}),
    savePrompt: (prompt: string, revision?: string) => request<HarnessConfig>("v2/harness", {
      method: "PATCH", body: JSON.stringify({system_prompt: prompt,
        ...(revision ? {expected_revision: revision} : {})})}),
    saveProfiles: (profiles: HarnessProfileDraft[], revision?: string) => request<HarnessConfig>("v2/harness", {
      method: "PATCH", body: JSON.stringify({profiles,
        ...(revision ? {expected_revision: revision} : {})})}),
    saveAgentColor: (id: string, hue: number | null, revision: string) => request<HarnessConfig>("v2/harness", {
      method: "PATCH", body: JSON.stringify({agent_colors: {[id]: hue}, expected_revision: revision}),
    }),
    saveSkillsRoot: (root: string | null, revision?: string) => request<HarnessConfig>("v2/harness", {
      method: "PATCH", body: JSON.stringify({skills_root: root, expected_revision: revision})}),
  };
}


export interface MemberTools {
  skills?: string[];
  available_skills?: string[];
  skills_inherited?: boolean;
  revision?: number;
  personal_prompt?: string;
  reasoning_effort?: string;
  reasoning_options?: string[];
  model_reasoning_effort?: string;
  tools: string[];
  available_tools: string[];
  core_tools: string[];
  required_tools?: string[];
  tool_catalog?: ToolEntry[];
  unsupported_tools?: string[];
  restricted_tools?: string[];
  availability?: "configured" | "offline";
  writable?: boolean;
  writable_message?: string | null;
}

export interface ConversationCatalog {
  activity?: Record<string, {running: number; total: number; unanswered: number; offline?: boolean; pending_async_tools?: number}>;
  available_modes: PermissionModeOption[];
  sessions: Conversation[];
  presets: AgentPreset[];
  /** 后端若在列表接口里给出默认工作区（工程根），新建会话弹窗用它预填；缺省即留空。 */
  workspace?: string | null;
  default_workspace?: string | null;
  project_root?: string | null;
}

/** 新建会话的回执；`workspaceApplied: false` 表示后端还是旧契约、本次未绑定工作区。 */
export interface ConversationCreateResult {
  session: Conversation;
  workspaceApplied: boolean;
}

export interface Goal {
  non_blocking?: boolean;
  id: string;
  objective: string;
  agents: string[];
  status: "running" | "idle" | "paused" | "blocked" | "completed" | "cancelled" | "limit";
  continuous?: boolean;
  deadline_at?: number | null;
  next_review_at?: number | null;
  hold_until_deadline?: boolean;
  round: number;
  max_rounds: number | null;
  member_status?: Record<string, "pending" | "running" | "waiting" | "reported" | "done" | "exhausted" | "blocked" | "continue" | "wait" | "external">;
  reason?: string | null;
}

export function goalRoundLabel(goal: Goal) {
  return goal.max_rounds === null ? `第 ${goal.round} 轮` : `${goal.round}/${goal.max_rounds} 轮`;
}

export const goalLabels: Record<Goal["status"], string> = {
  running: "执行中", idle: "待命", paused: "暂停", blocked: "受阻", completed: "已完成", cancelled: "已取消", limit: "已达上限",
};

export interface HarnessState {
  pending_async_tools?: number;
  background_goal_ids?: string[];
  questions_disabled?: boolean;
  questions?: Array<{id: string; agent: string; goal: string; background: string; question: string;
    options: string[]; answer?: string; answered_at?: number; automatic?: boolean; created_at: number}>;
  goals?: Goal[];
  permission?: {valid: boolean; mode: string};
  concurrency?: number;
  /** 每成员上下文占用估算（tokens/window/percent）；旧服务没有该字段。 */
  context_usage?: Record<string, {tokens: number | null; window: number; percent: number | null}>;
  can_run: boolean;
  participants: string[];
  messages: DirectMessage[];
  stream: StreamEntry[];
  agents: AgentState[];
  running: string[];
  /** 后端返回 [agent, context] 二元组，不是纯字符串数组。 */
  queued: Array<[string, unknown]>;
  /** 会话级运行状态与待核对派发（旧服务可能不返回）。 */
  run_status?: "ready" | "offline" | "missing_credential" | "invalid_config";
  dispatch_needs_check?: unknown[];
}

export interface SearchHit {
  kind: string;
  ref_id?: string;
  source?: string;
  summary: string;
}

export interface SearchSession {
  agent: string;
  session_id: string;
  messages: {role: string; text: string}[];
}

export interface SearchResult {
  hits: SearchHit[];
  sessions?: SearchSession[];
}

export interface ChatResult {
  kind?: string;
  results?: {agent: string; status: "compacted" | "not_needed" | "failed"; error?: string}[];
  goals?: Goal[];
  deferred: boolean;
}

function hasReceiptId(value: unknown) {
  return value !== null && typeof value === "object" && "id" in value &&
    typeof value.id === "string" && value.id.length > 0;
}

function chatReceipt(value: unknown, text: string): value is ChatResult {
  if (value === null || typeof value !== "object" || !("deferred" in value) ||
      typeof value.deferred !== "boolean") return false;
  const command = /^\/([a-z_]+)(?:\s|$)/i.exec(text.trim())?.[1].toLowerCase();
  if (!command) return !("kind" in value) && "message" in value && hasReceiptId(value.message);
  if (!("kind" in value) || value.kind !== command) return false;
  if (command === "compact") return "results" in value && Array.isArray(value.results) && value.results.length > 0 &&
    value.results.every(item => typeof item?.agent === "string" && (item.status === "compacted" ||
      item.status === "not_needed" || (item.status === "failed" && typeof item.error === "string")));
  if (command === "goal") return "goals" in value && Array.isArray(value.goals) && value.goals.every(goal =>
    hasReceiptId(goal) && typeof goal.objective === "string" && stringList(goal.agents) &&
    Object.hasOwn(goalLabels, goal.status) && Number.isInteger(goal.round) &&
    (goal.max_rounds === null || Number.isInteger(goal.max_rounds)));
  return true;
}

class HarnessRequestError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string) {
    super(`${code ?? status}: ${message}`);
  }
}

export function memberToolSaveRejected(reason: unknown) {
  return reason instanceof HarnessRequestError && (
    (reason.status === 404 && reason.code === "not_found") ||
    (reason.status === 400 && ["config", "permission", "member_tools_unavailable", "member_tools_conflict"].includes(reason.code ?? ""))
  );
}

async function request<T>(
  path: string,
  init?: RequestInit,
  validate?: (value: unknown) => boolean,
  invalidResponse = "聊天回执不完整，发送结果未确认",
  invalidJson = "无法解码聊天回执，发送结果未确认",
): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as {error?: string; message?: string} | null;
    throw new HarnessRequestError(response.status, typeof detail?.error === "string" ? detail.error : undefined,
      typeof detail?.message === "string" ? detail.message : "");
  }
  const data: unknown = await response.json().catch((reason: unknown) => {
    if (validate) throw new Error(invalidJson, {cause: reason});
    return {};
  });
  if (validate && !validate(data)) throw new Error(invalidResponse);
  return data as T;
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isMemberTools(value: unknown): value is MemberTools {
  return !!value && typeof value === "object" &&
    "tools" in value && stringList(value.tools) &&
    (!('skills' in value) || stringList(value.skills)) &&
    (!('available_skills' in value) || stringList(value.available_skills)) &&
    (!('skills_inherited' in value) || typeof value.skills_inherited === 'boolean') &&
    "available_tools" in value && stringList(value.available_tools) &&
    "core_tools" in value && stringList(value.core_tools) &&
    (!("writable" in value) || typeof value.writable === "boolean") &&
    (!("availability" in value) || value.availability === "configured" || value.availability === "offline") &&
    (!("required_tools" in value) || stringList(value.required_tools)) &&
    (!("tool_catalog" in value) || (Array.isArray(value.tool_catalog) && value.tool_catalog.every(entry =>
      entry && typeof entry.name === "string" && typeof entry.description === "string" && typeof entry.required === "boolean"))) &&
    (!("unsupported_tools" in value) || stringList(value.unsupported_tools)) &&
    (!("restricted_tools" in value) || stringList(value.restricted_tools));
}

function isWritableMemberTools(value: unknown): value is MemberTools {
  return isMemberTools(value) && value.writable === true && value.availability === "configured" &&
    Array.isArray(value.unsupported_tools) && Array.isArray(value.restricted_tools) &&
    "defaults" in value && !!value.defaults && typeof value.defaults === "object" &&
    "tools" in value.defaults && stringList(value.defaults.tools);
}

function isAgentRef(value: unknown): value is AgentRef {
  return value !== null && typeof value === "object" &&
    "id" in value && typeof value.id === "string" &&
    "version" in value && typeof value.version === "number" && Number.isSafeInteger(value.version);
}

function isAgentModelSettings(value: unknown): value is AgentModelSettings {
  if (value === null || typeof value !== "object") return false;
  const model = value as Record<string, unknown>;
  return ["provider_id", "base_url", "api", "credential_ref", "name"].every(
    (field) => !(field in model) || model[field] === undefined || typeof model[field] === "string") &&
    (!("network" in model) || model.network === undefined || typeof model.network === "boolean");
}

function isAgentVersion(value: unknown): value is AgentVersion {
  if (!isAgentRef(value)) return false;
  const record = value as unknown as Record<string, unknown>;
  for (const field of ["profile", "prompt", "personal_prompt"]) {
    if (field in record && record[field] !== undefined && typeof record[field] !== "string") return false;
  }
  // 至少得有一种提示词字段，否则记录不可展示；旧 `prompt` 与新 `personal_prompt` 都接受。
  if (typeof record.prompt !== "string" && typeof record.personal_prompt !== "string") return false;
  if ("model" in record && record.model !== undefined && record.model !== null &&
      !isAgentModelSettings(record.model)) return false;
  if ("skills" in record && record.skills !== undefined && !stringList(record.skills)) return false;
  if ("tools" in record && record.tools !== undefined && !stringList(record.tools)) return false;
  return true;
}

function isPermissionModeOption(value: unknown): value is PermissionModeOption {
  if (value === null || typeof value !== "object") return false;
  const option = value as Record<string, unknown>;
  return typeof option.mode === "string" && option.mode.length > 0 &&
    (!("available" in option) || option.available === undefined || typeof option.available === "boolean") &&
    (!("reason" in option) || option.reason === undefined || typeof option.reason === "string") &&
    (!("tools" in option) || option.tools === undefined || stringList(option.tools));
}

function isSessionPermission(value: unknown): value is SessionPermission {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (typeof record.mode !== "string" || record.mode.length === 0) return false;
  if (!Array.isArray(record.available_modes)) return false;
  if (!record.available_modes.length || !record.available_modes.every(isPermissionModeOption)) return false;
  if ("approval_policy" in record && record.approval_policy !== undefined &&
      record.approval_policy !== null && typeof record.approval_policy !== "string") return false;
  return true;
}

const libraryPath = "v2/agent-library";
const canonicalLibraryPath = `${libraryPath}?schema=canonical`;
const invalidLibrary = "Agent 版本库响应无效";
const isAgentLibrary = (value: unknown): value is AgentLibrary =>
  !!value && typeof value === "object" && "versions" in value &&
  Array.isArray(value.versions) && value.versions.every(isAgentVersion) &&
  "profiles" in value && stringList(value.profiles);

export const agentLibrary = {
  rename: (previous: string, id: string) => request<{id: string; previous: string; warning?: string}>(libraryPath,
    {method: "PATCH", body: JSON.stringify({previous, id})}),
  list: (signal: AbortSignal) => request<AgentLibrary>(canonicalLibraryPath, {signal, cache: "no-store"},
    isAgentLibrary, invalidLibrary, invalidLibrary),
  create: (draft: AgentDraft) => request<AgentVersion>(libraryPath,
    {method: "POST", body: JSON.stringify(draft)}, isAgentVersion, invalidLibrary, invalidLibrary),
};

export const conversations = {
  list: () => request<ConversationCatalog>("v2/conversations"),
  rename: (id: string, title: string) => request<Conversation>(`v2/conversations/${encodeURIComponent(id)}`,
    {method: "PATCH", body: JSON.stringify({title})}),
  remove: (id: string) => request<{id: string; archived: boolean}>(`v2/conversations/${encodeURIComponent(id)}`,
    {method: "DELETE", body: JSON.stringify({stop: true})},
    value => !!value && typeof value === "object" && "id" in value && value.id === id &&
      "archived" in value && value.archived === true, "会话删除结果未确认", "无法读取会话删除回执"),
  /** 不重试删减配置；服务必须明确接受全部提交字段。 */
  create: async (title: string, agents: string[], workspace?: string, permission_mode = "read-only"): Promise<ConversationCreateResult> => {
    const session = await request<Conversation>("v2/conversations", {method: "POST",
      body: JSON.stringify({title, agents, permission_mode, ...(workspace ? {workspace} : {})})});
    return {session, workspaceApplied: Boolean(workspace)};
  },
};

export function conversationApi(sessionId: string) {
  const prefix = `v2/conversations/${encodeURIComponent(sessionId)}`;
  const memberTools = (agent: string) => `${prefix}/agents/${encodeURIComponent(agent)}/settings`;
  const permission = (init: RequestInit) => request<SessionPermission>(`${prefix}/permission`, init,
    isSessionPermission, "会话权限回执不完整", "会话权限回执不是有效 JSON");
  return {
    state: (signal?: AbortSignal) => request<HarnessState>(`${prefix}/state`,
      signal ? {signal, cache: "no-store"} : {cache: "no-store"}),
    permission: (signal: AbortSignal) => permission({signal, cache: "no-store"}),
    setMode: (mode: string) => permission({method: "PATCH", body: JSON.stringify({mode})}),
    setConcurrency: (concurrency: number) => permission({method: "PATCH", body: JSON.stringify({concurrency})}),
    memberTools: (agent: string, signal: AbortSignal) => request<MemberTools>(
      memberTools(agent), {signal, cache: "no-store"},
      (value) => isMemberTools(value) && (value.writable !== true || isWritableMemberTools(value)),
      "成员工具响应无效", "成员工具响应无效"),
    updateMemberTools: (agent: string, tools: string[], signal: AbortSignal) => request<MemberTools>(
      memberTools(agent), {method: "PATCH", body: JSON.stringify({tools}), signal},
      isWritableMemberTools, "成员工具保存回执无效", "成员工具保存回执无效"),
    updateMemberSkills: (agent: string, skills: string[] | null, revision: number | undefined, signal: AbortSignal) =>
      request<MemberTools>(memberTools(agent), {method: "PATCH", body: JSON.stringify({skills, revision}), signal},
        value => isWritableMemberTools(value) && stringList(value.skills), "成员技能保存回执无效", "成员技能保存回执无效"),
    workspacePrompt: (agent: string, signal: AbortSignal) =>
      request<{content: string; version: number; fixed: string; commanders: string[]}>(
        `${prefix}/agents/${encodeURIComponent(agent)}/workspace-prompt`, {signal, cache: "no-store"}),
    saveWorkspacePrompt: (agent: string, content: string, expected_version: number) =>
      request<{version: number}>(`${prefix}/agents/${encodeURIComponent(agent)}/workspace-prompt`,
        {method: "PATCH", body: JSON.stringify({content, expected_version})}),
    updateMemberWorkspace: (agent: string, patch: {reasoning_effort?: string | null; revision?: number}) =>
      request<MemberTools>(memberTools(agent), {method: "PATCH", body: JSON.stringify(patch)}),
    /** 该成员在当前会话下的聊天记录（它视角的共享流 + 最近一轮过程）。 */
    transcript: (agent: string, signal: AbortSignal) => request<AgentTranscript>(
      `${prefix}/agents/${encodeURIComponent(agent)}/transcript`, {signal, cache: "no-store"},
      isAgentTranscript, "聊天记录响应无效", "聊天记录响应不是有效 JSON"),
    transcriptHistory: (agent: string, before: string, signal: AbortSignal) => request<AgentTranscriptPage>(
      `${prefix}/agents/${encodeURIComponent(agent)}/transcript?before=${encodeURIComponent(before)}`, {signal, cache: "no-store"},
      value => {
        const page = value as AgentTranscriptPage | null;
        return page?.agent === agent && Array.isArray(page.runs) &&
          page.runs.every(run => Number.isSafeInteger(run?.dispatch) && Array.isArray(run?.entries)) &&
          (page.older_cursor === null ||
            (typeof page.older_cursor === "string" && /^[1-9]\d*\.[1-9]\d*$/.test(page.older_cursor) && page.older_cursor !== before));
      }, "历史记录响应无效", "历史记录响应不是有效 JSON"),
    transcriptStream: (agent: string) => new EventSource(`/api/${prefix}/agents/${encodeURIComponent(agent)}/transcript?stream=delta`),
    trace: (signal: AbortSignal) => request<ConversationTrace>(`${prefix}/trace?recent=1&limit=200`, {signal}),
    chat: (text: string, requestId?: string) =>
      request<ChatResult>(`${prefix}/chat`, {
        method: "POST",
        body: JSON.stringify({text, run: true, request_id: requestId}),
      }, (value) => chatReceipt(value, text)),
    stop: () =>
      request<{stopped: string[]}>(`${prefix}/stop`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    compact: (agent: string, instructions?: string) =>
      request<{agent: string; status: "compacted" | "not_needed"}>(`${prefix}/agents/${encodeURIComponent(agent)}/compact`, {
        method: "POST", body: JSON.stringify({instructions}),
      }),
    reception: (agent: string, blocked: boolean) =>
      request<{agent: string; blocked: boolean}>(`${prefix}/agents/${encodeURIComponent(agent)}/reception`, {
        method: "PATCH",
        body: JSON.stringify({blocked}),
      }),
    view: (query: string, include_session: string[]) =>
      request<SearchResult>(`${prefix}/view`, {
        method: "POST",
        body: JSON.stringify({query, include_session, limit: 30}),
      }),
  };
}

interface PermissionModeOption {
  mode: string;
  available?: boolean;
  reason?: string;
  tools?: string[];
}

export interface SessionPermission {
  mode: string;
  valid?: boolean;
  concurrency?: number;
  concurrency_range?: [number, number];
  available_modes: PermissionModeOption[];
  default_mode?: string;
  approval_policy?: string;
  bash?: "disabled" | "sandbox_required" | "local";
}

export const COMMAND_LABELS: Record<string, string> = {
  commander_permission: "指挥官名单已写入对话",
  goal: "目标指令已处理",
  add_agent: "Agent 已加入",
  remove_agent: "Agent 已移出",
  list_agent: "成员列表已写入对话",
  stop: "已提交硬停止",
  help: "帮助已写入对话",
};

export const STATUS_LABELS: Record<string, string> = {
  active: "进行中",
  proposed: "待开始",
  working: "处理中",
  review_pending: "待核查",
  done: "已结项",
  rejected: "已驳回",
  cancelled: "已取消",
  idle: "空闲",
  running: "运行中",
  waiting: "等待中",
  error: "错误",
  interrupted: "已停止",
};

export function statusLabel(status: string) {
  return STATUS_LABELS[status] ?? status;
}

/**
 * Agent 候选合并：配置预设按后端顺序在前，库内多出来的 id 按不区分大小写的字母序追加；
 * 按 id 去重（先到先得），空串丢弃。输入只影响候选列表，不触发请求。
 */
export function mergeAgentIds(presets: string[], library: string[]) {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const id of presets) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  const extra = [...new Set(library.filter(Boolean))].sort((left, right) => {
    const folded = left.toLowerCase().localeCompare(right.toLowerCase());
    return folded || left.localeCompare(right);
  });
  for (const id of extra) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  return merged;
}

/**
 * Agent 模型展示：canonical 的 `model` 在就显示「名称（提供方）」；只有旧 `profile` 时
 * 明确标成 `profile: xxx`（不冒充模型）；两者都没有才说未配置。任何字段缺失都不抛错。
 */
export function agentModelLabel(version: AgentVersion | null | undefined) {
  const model = version?.model;
  const name = model?.name?.trim();
  const provider = model?.provider_id?.trim();
  if (name && provider) return `${name}（${provider}）`;
  if (name) return name;
  if (provider) return provider;
  if (version?.profile) return `profile: ${version.profile}`;
  return "未配置模型";
}

const HUMAN_LABEL = "我";

export function streamLabel({kind, source}: Pick<StreamEntry, "kind" | "source">) {
  if (kind === "user") return HUMAN_LABEL;
  if (kind === "system") return "系统";
  if (kind === "direct_exchange") return "点对点";
  if (kind === "team_broadcast") return `${source ?? "Agent"} · 群聊发言`;
  if (source === "user") return "工作流";
  return source ?? "Harness";
}

export function streamSummary({kind, source, summary}: Pick<StreamEntry, "kind" | "source" | "summary">) {
  if (source !== "user") return summary;
  if (kind === "user") return summary === "user 在群聊发言" ? "群聊发言" : summary;
  if (kind === "agent_added" || kind === "agent_removed") {
    return summary.replace(/^用户把 /, "");
  }
  return summary;
}

export function clock(value: number) {
  if (!value) return "";
  return new Date(Number(value)).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}
import type { ConversationTrace } from "./trace-protocol.generated";
export type { TraceEvent } from "./trace-protocol.generated";

