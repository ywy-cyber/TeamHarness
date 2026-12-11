import {complete} from '../infrastructure/provider.mjs';
import {createWorkspaceRoleBroker} from './workspace-role-broker.mjs';

const denied = () => Object.assign(new Error('工作区角色文件披露不可用'), {code: 'workspace_role_denied'});

export async function openServeWorkspaceRole({binary, anchor, scope, confirm, shutdown, offerMs, idleMs}) {
  if (typeof confirm !== 'function' || typeof anchor?.close !== 'function') throw denied();
  const broker = createWorkspaceRoleBroker({binary, shutdown, offerMs, idleMs});
  try {
    await broker.operator.setBinding(scope);
    const offer = await broker.operator.prepare(anchor);
    if (await confirm(offer, shutdown) !== true) throw denied();
    await broker.operator.confirm(offer);
  } catch (error) {
    await broker.operator.close();
    throw error;
  }

  return Object.freeze({
    async complete({conversationId, memberId, filename, profileId, settings, context, signal,
      assertDispatchCurrent, transport, kernel}) {
      if (transport !== undefined || kernel !== undefined || settings?.api !== 'openai-chat-completions' ||
        typeof assertDispatchCurrent !== 'function') throw denied();
      const endpoint = settings.base_url.replace(/\/$/, '') + '/chat/completions';
      const requestScope = {conversationId, memberId, filename, profileId, endpoint, model: settings.model,
        providerId: settings.provider_id, purpose: 'workspace-role-prompt'};
      signal?.throwIfAborted();
      if (assertDispatchCurrent() !== true) throw denied();
      const {content, receipt} = await broker.reader.read(requestScope, {signal});
      const workspaceRole = {content, assertCurrent(destination) {
        if (assertDispatchCurrent() !== true) throw denied();
        broker.reader.assertCurrent(receipt, {...requestScope, ...destination});
        return true;
      }};
      return complete(settings, context, signal, undefined, {workspaceRole});
    },
    revoke: broker.operator.revoke,
    close: broker.operator.close,
  });
}
