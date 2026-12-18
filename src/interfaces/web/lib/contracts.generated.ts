// 由 scripts/generate-contract-types.mjs 从 contracts/*.schema.json 生成，请勿手改。

// 修改契约请改 schema 后运行：node scripts/generate-contract-types.mjs

export interface AgentVersion {
  id: string;
  version: number;
  personal_prompt: string;
  model?: AgentModel | null;
  profile?: string;
  tools?: Array<string>;
  created_at?: number | null;
}

export interface AgentModel {
  provider_id: string;
  base_url: string;
  api: "openai-responses" | "openai-chat-completions";
  credential_ref: string;
  network: boolean;
  name?: string;
}

export interface AgentRef {
  id: string;
  version: number;
}

export interface AgentDraft {
  id: string;
  profile: string;
  tools?: Array<string>;
  prompt: string;
}

export interface AgentLibrary {
  versions: Array<AgentVersion>;
  profiles: Array<string>;
}

export interface Conversation {
  id: string;
  title: string;
  agents?: Array<string>;
  created_at?: number | null;
  workspace?: string | null;
}

export interface SessionPreset {
  id: string;
  profile: string;
  model: string;
  tools: Array<string>;
  network: boolean;
  run_status: "ready" | "offline" | "missing_credential";
}

export interface SessionCatalog {
  sessions: Array<Conversation>;
  presets: Array<SessionPreset>;
}

export interface SessionCreateResult {
  session: Conversation;
  workspaceApplied: boolean;
}

export interface MemberRole {
  agent_ref?: MemberRef | null;
  workspace_prompt: string | null;
  workspace_prompt_available: boolean;
}

export interface MemberRef {
  id: string;
  version: number;
}

export interface MemberTool {
  name: string;
  description: string;
  required: boolean;
}

export interface MemberTools {
  tools: Array<string>;
  available_tools: Array<string>;
  required_tools: Array<string>;
  tool_catalog: Array<MemberTool>;
  core_tools: Array<string>;
  unsupported_tools?: Array<string>;
  restricted_tools?: Array<string>;
  availability?: "configured" | "offline";
  writable?: boolean;
  writable_reason?: string | null;
  writable_message?: string | null;
  active_tools?: Array<string>;
  granted_tools?: Array<string>;
  permission_mode?: string;
  agents_md?: string | null;
}

export interface MemberConfigFile {
  agent: string;
  filename?: string | null;
  available?: boolean;
  chars?: number;
  reason?: string | null;
  message?: string | null;
}

export interface MemberConfig {
  session?: string;
  source?: string;
  agents?: Array<string>;
  roster?: Array<string>;
  consistent?: boolean;
  workspace_prompt?: Record<string, unknown> | null;
  workspace_prompt_text?: Record<string, unknown> | null;
  workspace_prompt_errors?: Record<string, unknown> | null;
  files?: Array<MemberConfigFile>;
  workspace?: string | null;
}
