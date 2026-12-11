import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, open, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

const scope = {conversationId: 'fixture', memberId: 'A', filename: 'role.md', profileId: 'offline',
  providerId: 'test', model: 'test', endpoint: 'https://example.invalid/v1', purpose: 'workspace-role-prompt'};
const secret = 'fixture-body-must-not-be-printed';

async function fixture(run) {
  const binary = process.env.ROOT_MARKDOWN_HELPER;
  assert(binary, 'Set ROOT_MARKDOWN_HELPER to the absolute path of the offline G27 build');
  const directory = await mkdtemp(path.resolve('tmp/g34-fixture-'));
  const root = path.join(directory, 'root');
  let held;
  try {
    await mkdir(root);
    await writeFile(path.join(root, 'role.md'), secret);
    held = await open(root);
    await run({root, directory, async invoke({enable = true, inherit = true, respond} = {}) {
      const child = spawn(process.execPath, ['src/interfaces/cli/main.mjs', 'workspace-role-preview',
        ...(enable ? ['--enable'] : []), '--helper', binary, '--scope', JSON.stringify(scope)],
      {stdio: ['pipe', 'pipe', 'pipe', inherit ? held.fd : 'ignore']});
      let stdout = '', stderr = '', handled = false, response;
      child.stdin.on('error', () => {});
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => {
        stderr += chunk;
        const end = stderr.indexOf('\n');
        if (handled || end < 0 || !respond) return;
        handled = true;
        response = Promise.resolve().then(() => respond(JSON.parse(stderr.slice(0, end)).workspace_role_offer))
          .then(answer => child.stdin.end(answer), error => { child.stdin.end(); return error; });
      });
      const code = await new Promise((resolve, reject) => child.once('error', reject).once('close', resolve));
      const failure = await response;
      if (failure instanceof Error) throw failure;
      return {code, stdout, stderr};
    }});
  } finally {
    await held?.close();
    await rm(directory, {recursive: true});
  }
}

test('formal CLI reads only the explicitly confirmed held root and discloses no content', async () => {
  await fixture(async ({root, directory, invoke}) => {
    const result = await invoke({respond: async offer => {
      assert.deepEqual(offer.scope, scope);
      assert.match(offer.device, /^\d+$/);
      assert.match(offer.inode, /^\d+$/);
      await rename(root, path.join(directory, 'held'));
      await mkdir(root);
      return `${offer.confirm}\n`;
    }});
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {status: 'verified', provider_sent: false});
    assert(!`${result.stdout}${result.stderr}`.includes(secret));
  });
});

test('CLI denies missing opt-in, missing directory FD, wrong challenge and replay in a new process', async () => {
  await fixture(async ({invoke}) => {
    for (const options of [{enable: false}, {inherit: false}]) {
      const result = await invoke(options);
      assert.equal(result.code, 1);
      assert(!result.stderr.includes('workspace_role_offer'));
    }
    let oldChallenge;
    const wrong = await invoke({respond: offer => {
      oldChallenge = offer.confirm;
      return 'wrong\n';
    }});
    assert.equal(wrong.code, 1);
    assert.equal(wrong.stdout, '');
    const replay = await invoke({respond: () => `${oldChallenge}\n`});
    assert.equal(replay.code, 1);
    assert.equal(replay.stdout, '');
  });
});
