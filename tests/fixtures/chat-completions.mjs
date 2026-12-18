import {config} from '../../src/infrastructure/config.mjs';

export const settingsFor = workspace => config({provider_id: 'fixture', base_url: 'https://example.invalid/v1',
  api: 'openai-chat-completions', model: 'fixture-model', credential_ref: 'env:HARNESS_TEST_MISSING_KEY',
  system_prompt: 'fixture system', workspace, network: false, tools: [], timeout_ms: 100, max_output: 100});
export const reply = (content = 'fixture ok') => async () => ({ok: true,
  json: async () => ({choices: [{message: {content}, finish_reason: 'stop'}]})});
export const callReply = (name, args, id = 'call-1') => ({ok: true, json: async () => ({
  choices: [{message: {tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}]}}]
})});
