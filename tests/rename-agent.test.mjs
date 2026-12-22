import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ContextLog} from '../src/infrastructure/context-log.mjs';
import {Store} from '../src/infrastructure/store.mjs';
import {initializeDatabase} from '../src/interfaces/cli/init-db.mjs';
import {renameAgent} from '../src/prototypes/team-runtime-host/rename-agent.mjs';

test('renaming preserves identity across storage and rolls back if another session is busy', context => {
  const directory = mkdtempSync(join(tmpdir(), 'rename-agent-'));
  const files = ['root', 'session'].map(name => join(directory, `${name}.sqlite`));
  const [root, session] = files.map(file => {
    initializeDatabase(file);
    return new Store(file);
  });
  context.after(() => {
    root.close();
    session.close();
    rmSync(directory, {recursive:true, force:true});
  });
  root.put('agent-library:A:1', {id:'A', version:1, prompt:'A'});
  root.put('agent-library:A:2', {id:'A', version:2, prompt:'A'});
  root.put('agent-library-counter:A', 2);
  root.put('agent-library:B:1', {id:'B', version:1});
  root.put('conversation:sample', {agents:['A','B']});
  session.put('conversation-config:sample', {agents:['A','B'], workspace_prompt:{A:'A.md'}});
  session.put('commander:A', true);
  session.put('agent-settings:A', {tools:['read']});
  session.put('goal:G-0001', {status:'paused', agents:['A'], reports:{A:'A reviewed'}});
  session.put('agent-transcript:A:1:1', {dispatch:1});
  new ContextLog(session,'context-history:agent:A').append([{type:'message',id:'first',parentId:null,
    harnessSnapshot:{version:3,prompt:'rules'},message:{role:'user',content:'@A hello'}}]);
  new ContextLog(session,'context-history:agent:B').append([{type:'message',id:'peer',parentId:null,
    workspaceChange:{fixed:'指挥官：@A、@AB、@A-1',text:'A'},
    message:{role:'user',streamSource:'A',content:'A and AB'}},
    {type:'compaction',id:'checkpoint',parentId:'peer',firstKeptEntryId:'peer',summary:'A reviewed',
      timestamp:new Date().toISOString(),teamSnapshot:{streamKind:'team_snapshot',
        content:[{type:'text',text:'snapshot\n[{"agent":"A"},{"agent":"AB"}]\nend'}]}}]);
  session.database.exec(`INSERT INTO ledger_roster VALUES ('default','A',1,1);
    INSERT INTO team_dispatch(id,generation,agent,context,status) VALUES(1,1,'A','{}','pending');
    INSERT INTO ledger_message(id,team_id,kind,source,targets,points,body,created_at)
      VALUES('M-0001','default','direct','B','["A"]','[]','@A hello',1)`);
  const rename = id => renameAgent(root.database, 'A', id, files.slice(1));
  assert.throws(() => rename('b'), {code:'conflict'});
  assert.throws(() => rename('C'), {code:'session_busy'});
  assert.equal(root.get('agent-library:A:2').id, 'A');
  assert.equal(root.get('agent-library:C:2'), undefined);
  session.database.exec("UPDATE team_dispatch SET status='finished'");
  rename('C');
  assert.equal(root.get('agent-library-counter:C'), 2);
  assert.deepEqual(root.get('agent-library:C:1'), {id:'C',version:1,prompt:'A'});
  assert.deepEqual(root.get('conversation:sample').agents, ['C','B']);
  assert.equal(session.get('commander:C'), true);
  assert.deepEqual(session.get('agent-settings:C').tools, ['read']);
  assert.equal(session.get('conversation-config:sample').workspace_prompt.C, 'A.md');
  assert.equal(session.get('agent-transcript:C:1:1').dispatch, 1);
  assert.deepEqual(session.get('goal:G-0001').reports, {C:'A reviewed'});
  const history = ContextLog.active(session.database,'C');
  assert.equal(history.harnessSnapshot.version, 3);
  assert.equal(history.messages[0].content,'@A hello');
  const peer = ContextLog.active(session.database,'B');
  assert.equal(peer.messages[1].content[0].text,'snapshot\n[{"agent":"C"},{"agent":"AB"}]\nend');
  assert.equal(peer.messages.at(-1).streamSource,'C');
  assert.equal(peer.messages.at(-1).content,'A and AB');
  const [entry] = ContextLog.entries(session.database,'context-history:agent:B',false);
  assert.deepEqual(entry.workspaceChange,{fixed:'指挥官：@C、@AB、@A-1',text:'A'});
  assert.match(session.database.prepare("SELECT summary FROM stream WHERE kind='system'").get().summary, /@A 已更名为 @C/);
  assert.equal(session.database.prepare('SELECT targets FROM ledger_message').get().targets, '["C"]');
});
