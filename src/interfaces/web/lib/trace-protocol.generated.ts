export interface TraceEvent {
  seq: number;
  run_id: string;
  step_id: string;
  parent_step_id: string | null;
  agent_id: string | null;
  kind: "run_started" | "run_finished" | "run_failed" | "run_cancelled" | "tool_started" | "tool_finished" | "tool_failed";
  at: number;
  code?: "malformed_tool_arguments" | "invalid_tool_arguments" | "provider_error" | "provider_timeout" | "provider_transport_error" | "provider_protocol_error" | "provider_in_band_error" | "output_limit" | "tool_error" | "tool_timeout" | "exec_failed" | "edit_mismatch" | "user_cancelled" | "paused" | "unknown_outcome" | "turn_limit" | "context_limit" | "control_stop" | "missing_credential" | "network_denied" | "runtime_error";
  tool_name?: string;
}

export interface ConversationTrace {
  next_cursor: number;
  events: Array<TraceEvent>;
}
