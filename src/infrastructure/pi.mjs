import {ensure} from './config.mjs';

// Normal Node resolution from the repository. Versions are pinned by the runtime lockfile.
let loaded;
export function pi() {
  return loaded ??= Promise.all([import('@earendil-works/pi-agent-core'), import('@earendil-works/pi-ai')])
    .then(([core, ai]) => ({Agent: core.Agent, Stream: ai.AssistantMessageEventStream,
      isContextOverflow: ai.isContextOverflow, isRecoverableLength: ai.isRecoverableLength}));
}

let compactionLoaded;
export function piCompaction() {
  return compactionLoaded ??= (async () => {
    const entry = import.meta.resolve('@earendil-works/pi-coding-agent');
    const [compaction, sessions, messages] = await Promise.all([
      import(new URL('core/compaction/compaction.js', entry)),
      import(new URL('core/session-manager.js', entry)),
      import(new URL('core/messages.js', entry)),
    ]);
    ensure(typeof sessions.buildSessionProjection === 'function' && typeof messages.convertToLlm === 'function',
      'engine_version', 'Pi compaction API mismatch; reinstall project dependencies using npm ci');
    return {...compaction, buildSessionProjection: sessions.buildSessionProjection, convertToLlm: messages.convertToLlm};
  })();
}
