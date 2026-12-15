
export interface Task {
  id: string;
  title: string;
  goal: string;
  acceptance: string;
  status: string;
  owner: string;
  priority: number;
  revision: number;
  created_at: number;
  close_evidence?: string | null;
}

export interface LedgerEvent {
  id: string;
  title: string;
  spec: string;
  kind: string;
  status: string;
  assignee: string[];
  task_id?: string | null;
  revision: number;
}

export interface MessagePoint {
  id: string;
  text: string;
}

export interface DirectMessage {
  id: string;
  kind: string;
  source: string;
  targets: string[];
  created_at: number;
  task_id?: string | null;
  event_id?: string | null;
  points?: MessagePoint[];
  body: string;
}

export interface StreamEntry {
  seq: number;
  kind: string;
  source?: string;
  at: number;
  summary: string;
  payload?: {
    help?: string;
    message?: {body?: string; targets?: string[]};
    /** 旧形状把 targets 放在 payload 顶层；新形状在 payload.message 里。 */
    targets?: string[];
    /** 点对点（direct_exchange）的读投影把正文放在顶层，供前端生成摘要。 */
    body?: string;
  };
}

export interface AgentState {
  agent: string;
  state: string;
  chat_cursor: number;
  inbox_cursor: number;
  can_run?: boolean;
  blocked?: boolean;
  compaction?: {enabled: boolean; checkpoints: number; last_at: string | null; busy: boolean};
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

/** 该成员在当前会话下的上下文快照（只读预览，不触发模型）。 */
export interface AgentMessage {
  role: string;
  content?: unknown;
  timestamp?: number;
  teamChatSeq?: number;
  teamBroadcastSeq?: number;
}
/** Agent 视角的聊天记录：它看到的共享流 + 它发出的消息 + 最近一轮思考。 */
export interface TranscriptEntry {
  kind: string;
  seq?: number;
  from?: string | null;
  to?: string[];
  name?: string;
  text: string;
}
export interface AgentTranscript {
  agent: string;
  session: string | null;
  cursors: {chat: number; inbox: number; broadcast: number};
  conversation: TranscriptEntry[];
  last_run: TranscriptEntry[];
}
const isAgentTranscript = (value: unknown): value is AgentTranscript => {
  const transcript = value as AgentTranscript | null;
  return !!transcript && typeof transcript === "object" && typeof transcript.agent === "string" &&
    Array.isArray(transcript.conversation) && Array.isArray(transcript.last_run);
};
export interface AgentContext {
  agent: string;
  session: string | null;
  system_prompt: string;
  model: {provider_id?: string; model?: string; network?: boolean};
  tools: string[];
  cursors: {chat: number; inbox: number; broadcast: number};
  role_messages: AgentMessage[];
  preloaded: AgentMessage[];
  messages: AgentMessage[];
}
const isAgentContext = (value: unknown): value is AgentContext => {
  const context = value as AgentContext | null;
  return !!context && typeof context === "object" && typeof context.agent === "string" &&
    typeof context.system_prompt === "string" && Array.isArray(context.messages) &&
    Array.isArray(context.tools);
};

/** Harness 层配置：system prompt 与模型供应商（凭据只给引用名）。 */
export interface HarnessProfileView {
  provider?: string;
  context_window?: number;
  max_output?: number;
  name: string;
  provider_id?: string;
  model?: string;
  network?: boolean;
  base_url?: string;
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
  name: string; provider_id: string; base_url: string; network: boolean; key: string; models: HarnessModelDraft[];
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


export interface MemberRole { agent_ref?: AgentRef | null; workspace_prompt: string | null; workspace_prompt_available: boolean }
/** 会话层不再绑定版本：只允许清除旧的 workspace prompt 指定。 */
export type MemberRolePatch = { workspace_prompt?: null };
/** `GET …/config` 的逐成员文件记录；字段全部可选，缺字段按降级处理。 */
export interface ConversationConfigFile {
  agent: string;
  filename?: string | null;
  available?: boolean;
  chars?: number;
  reason?: string | null;
  message?: string | null;
}
/** 旧 Node 服务没有该端点；新契约的只读会话配置投影。 */
export interface ConversationConfig {
  session?: string;
  source?: string;
  personal_prompt_text?: Record<string, string>;
  agents?: string[];
  roster?: string[];
  consistent?: boolean;
  workspace_prompt?: Record<string, string> | null;
  workspace_prompt_text?: Record<string, string> | null;
  workspace_prompt_errors?: Record<string, {error?: string; message?: string} | string> | null;
  files?: ConversationConfigFile[];
  /** 会话绑定的工作区绝对路径；旧服务不返回该字段。 */
  workspace?: string | null;
}
export interface MemberTools {
  skills?: string[];
  available_skills?: string[];
  skills_inherited?: boolean;
  revision?: number;
  personal_prompt?: string;
  personal_prompt_inherited?: boolean;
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

export interface TaskGoal {
  id: string;
  task_id: string;
  agents: string[];
  status: "running" | "paused" | "blocked" | "completed" | "cancelled" | "limit";
  round: number;
  max_rounds: number;
  reason?: string | null;
}

export const goalLabels: Record<TaskGoal["status"], string> = {
  running: "执行中", paused: "暂停", blocked: "受阻", completed: "已完成", cancelled: "已取消", limit: "达到轮次上限",
};

export interface HarnessState {
  goals?: TaskGoal[];
  permission?: {valid: boolean; mode: string};
  concurrency?: number;
  /** 每成员上下文占用估算（tokens/window/percent）；旧服务没有该字段。 */
  context_usage?: Record<string, {tokens: number; window: number; percent: number}>;
  can_run: boolean;
  participants: string[];
  tasks: Task[];
  events: LedgerEvent[];
  messages: DirectMessage[];
  stream: StreamEntry[];
  agents: AgentState[];
  running: string[];
  /** 后端返回 [agent, context] 二元组，不是纯字符串数组。 */
  queued: Array<[string, unknown]>;
  /** 会话级运行状态与待核对派发（旧服务可能不返回）。 */
  run_status?: "ready" | "offline" | "missing_credential" | "invalid_config";
  reviews?: unknown[];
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
  goals?: TaskGoal[];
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
  if (command === "goal") return "goals" in value && Array.isArray(value.goals) && value.goals.every(goal =>
    hasReceiptId(goal) && typeof goal.task_id === "string" && stringList(goal.agents) &&
    Object.hasOwn(goalLabels, goal.status) && Number.isInteger(goal.round) && Number.isInteger(goal.max_rounds));
  return command !== "new_task" || (
    "task" in value && hasReceiptId(value.task) && "message" in value && hasReceiptId(value.message)
  );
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

function isConversationConfigFile(value: unknown): value is ConversationConfigFile {
  if (value === null || typeof value !== "object") return false;
  const file = value as Record<string, unknown>;
  return typeof file.agent === "string" && file.agent.length > 0 &&
    (!("filename" in file) || file.filename === null || file.filename === undefined || typeof file.filename === "string") &&
    (!("available" in file) || typeof file.available === "boolean") &&
    (!("chars" in file) || typeof file.chars === "number") &&
    (!("reason" in file) || file.reason === null || file.reason === undefined || typeof file.reason === "string") &&
    (!("message" in file) || file.message === null || file.message === undefined || typeof file.message === "string");
}

function isTextRecord(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every((entry) => typeof entry === "string");
}

function isConversationConfig(value: unknown): value is ConversationConfig {
  if (value === null || typeof value !== "object") return false;
  const config = value as Record<string, unknown>;
  // `files` 是新端点的必备块；其余块缺了就降级，不整块判无效。
  if (!("files" in config) || !Array.isArray(config.files) || !config.files.every(isConversationConfigFile)) return false;
  if ("workspace_prompt_text" in config && config.workspace_prompt_text !== null &&
      config.workspace_prompt_text !== undefined && !isTextRecord(config.workspace_prompt_text)) return false;
  if ("workspace_prompt" in config && config.workspace_prompt !== null &&
      config.workspace_prompt !== undefined && !isTextRecord(config.workspace_prompt)) return false;
  if ("agents" in config && config.agents !== undefined && !stringList(config.agents)) return false;
  if ("roster" in config && config.roster !== undefined && !stringList(config.roster)) return false;
  if ("workspace" in config && config.workspace !== null && config.workspace !== undefined &&
      typeof config.workspace !== "string") return false;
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
  // 旧契约是字符串数组，新契约是对象数组；两种都放行，未知形状降级为不可用。
  if (!record.available_modes.every((item) => typeof item === "string" || isPermissionModeOption(item))) return false;
  if ("approval_policy" in record && record.approval_policy !== undefined &&
      record.approval_policy !== null && typeof record.approval_policy !== "string") return false;
  return true;
}

const libraryPath = "v2/agent-library";
/** 带模型字段的新形状；旧服务不认识该参数时回退旧接口。 */
const canonicalLibraryPath = `${libraryPath}?schema=canonical`;
const invalidLibrary = "Agent 版本库响应无效";
const isAgentLibrary = (value: unknown): value is AgentLibrary =>
  !!value && typeof value === "object" && "versions" in value &&
  Array.isArray(value.versions) && value.versions.every(isAgentVersion) &&
  "profiles" in value && stringList(value.profiles);

async function listAgentLibrary(signal: AbortSignal) {
  try {
    return await request<AgentLibrary>(canonicalLibraryPath, {signal, cache: "no-store"},
      isAgentLibrary, invalidLibrary, invalidLibrary);
  } catch (reason) {
    if (signal.aborted) throw reason;
    // canonical 不可用（旧服务拒绝该参数 / 形状不符）→ 回退旧形状；缺 model 由展示层降级。
    return request<AgentLibrary>(libraryPath, {signal, cache: "no-store"},
      isAgentLibrary, invalidLibrary, invalidLibrary);
  }
}

export const agentLibrary = {
  list: (signal: AbortSignal) => listAgentLibrary(signal),
  create: (draft: AgentDraft) => request<AgentVersion>(libraryPath,
    {method: "POST", body: JSON.stringify(draft)}, isAgentVersion, invalidLibrary, invalidLibrary),
};

export const conversations = {
  list: () => request<ConversationCatalog>("v2/conversations"),
  rename: (id: string, title: string) => request<Conversation>(`v2/conversations/${encodeURIComponent(id)}`,
    {method: "PATCH", body: JSON.stringify({title})}),
  remove: (id: string) => request<{id: string; archived: boolean}>(`v2/conversations/${encodeURIComponent(id)}`,
    {method: "DELETE"}),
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
  const role = (agent: string, init: RequestInit) => request<MemberRole>(
    `${prefix}/agents/${encodeURIComponent(agent)}/role`, init,
    // `agent_ref` 属于 harness 层；新契约可能不再返回该字段，缺省即按空处理。
    (value) => !!value && typeof value === "object" &&
      (!("agent_ref" in value) || value.agent_ref === null || value.agent_ref === undefined ||
        isAgentRef(value.agent_ref)) && "workspace_prompt" in value &&
      (value.workspace_prompt === null || typeof value.workspace_prompt === "string") &&
      "workspace_prompt_available" in value && typeof value.workspace_prompt_available === "boolean",
    "成员绑定响应无效", "成员绑定响应无效");
  const permission = (init: RequestInit) => request<SessionPermission>(`${prefix}/permission`, init,
    isSessionPermission, "会话权限回执不完整", "会话权限回执不是有效 JSON");
  return {
    state: (signal?: AbortSignal) => request<HarnessState>(`${prefix}/state`,
      signal ? {signal, cache: "no-store"} : {cache: "no-store"}),
    permission: (signal: AbortSignal) => permission({signal, cache: "no-store"}),
    /** 新旧契约共用的切档入口；旧服务只接受 read-only。 */
    setMode: (mode: string) => permission({method: "PATCH", body: JSON.stringify({mode})}),
    /** 会话级并发上限；旧服务没有该字段，调用方需按缺失降级。 */
    setConcurrency: (concurrency: number) => permission({method: "PATCH", body: JSON.stringify({concurrency})}),
    memberRole: (agent: string, signal: AbortSignal) => role(agent, {signal, cache: "no-store"}),
    /** 只读会话配置投影；旧服务没有该端点（404），调用方必须按缺失降级。 */
    config: (signal: AbortSignal) => request<ConversationConfig>(`${prefix}/config`,
      {signal, cache: "no-store"}, isConversationConfig, "会话配置响应无效", "会话配置响应不是有效 JSON"),
    memberTools: (agent: string, signal: AbortSignal) => request<MemberTools>(
      memberTools(agent), {signal, cache: "no-store"},
      (value) => isMemberTools(value) && (value.writable !== true || isWritableMemberTools(value)),
      "成员工具响应无效", "成员工具响应无效"),
    updateMemberSkills: (agent: string, skills: string[] | null, revision: number | undefined, signal: AbortSignal) =>
      request<MemberTools>(memberTools(agent), {method: "PATCH", body: JSON.stringify({skills, revision}), signal},
        value => isWritableMemberTools(value) && stringList(value.skills), "成员技能保存回执无效", "成员技能保存回执无效"),
    updateMemberTools: (agent: string, tools: string[], signal: AbortSignal) => request<MemberTools>(
      memberTools(agent), {method: "PATCH", body: JSON.stringify({tools}), signal},
      isWritableMemberTools, "成员工具保存回执无效", "成员工具保存回执无效"),
    updateMemberWorkspace: (agent: string, patch: {personal_prompt?: string | null; reasoning_effort?: string | null; revision?: number}) =>
      request<MemberTools>(memberTools(agent), {method: "PATCH", body: JSON.stringify(patch)}),
    updateMemberRole: (agent: string, patch: MemberRolePatch) =>
      role(agent, {method: "PATCH", body: JSON.stringify(patch)}),
    /** 该成员在当前会话下的聊天记录（它视角的共享流 + 最近一轮过程）。 */
    transcript: (agent: string, signal: AbortSignal) => request<AgentTranscript>(
      `${prefix}/agents/${encodeURIComponent(agent)}/transcript`, {signal, cache: "no-store"},
      isAgentTranscript, "聊天记录响应无效", "聊天记录响应不是有效 JSON"),
    /** 该成员在当前会话下的真实上下文（只读预览，不触发模型）。 */
    context: (agent: string, signal: AbortSignal) => request<AgentContext>(
      `${prefix}/agents/${encodeURIComponent(agent)}/context`, {signal, cache: "no-store"},
      isAgentContext, "上下文响应无效", "上下文响应不是有效 JSON"),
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
    run: (agent: string) =>
      request<unknown>(`${prefix}/run`, {
        method: "POST",
        body: JSON.stringify({agent}),
      }),
    view: (query: string, include_session: string[]) =>
      request<SearchResult>(`${prefix}/view`, {
        method: "POST",
        body: JSON.stringify({query, include_session, limit: 30}),
      }),
  };
}

/** 新契约的单档条目（`available_modes` 的对象形状）；字段缺失按降级处理。 */
export interface PermissionModeOption {
  mode: string;
  available?: boolean;
  reason?: string;
  tools?: string[];
}

export interface DeniedTool {
  tool: string;
  code?: string;
  reason?: string;
}

/**
 * 会话权限回执的两种契约：
 * - 旧（现役 Node）：`{mode: "legacy" | "read-only", available_modes: string[]}`
 * - 新（Rust 候选）：`{mode, default_mode, available_modes: PermissionModeOption[],
 *   granted_tools, denied_tools, approval_policy, exec}`
 */
export interface SessionPermission {
  mode: string;
  valid?: boolean;
  /** 会话级并发上限；旧服务没有该字段。 */
  concurrency?: number;
  concurrency_range?: [number, number];
  available_modes: string[] | PermissionModeOption[];
  default_mode?: string;
  granted_tools?: string[];
  denied_tools?: DeniedTool[];
  approval_policy?: string;
  exec?: string;
}

export const COMMAND_LABELS: Record<string, string> = {
  goal: "目标指令已处理",
  new_task: "任务已建立",
  satisfy_task: "任务已结项",
  event: "事项已建立",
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
  if (kind === "handoff") return `${source ?? "Agent"} → ${HUMAN_LABEL}`;
  if (source === "user") return "工作流";
  return source ?? "Harness";
}

export function streamSummary({kind, source, summary}: Pick<StreamEntry, "kind" | "source" | "summary">) {
  if (source !== "user") return summary;
  if (kind === "user") return summary === "user 在群聊发言" ? "群聊发言" : summary;
  if (kind.startsWith("task_") || kind.startsWith("event_")) {
    return summary.replace(/^user /, "");
  }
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

