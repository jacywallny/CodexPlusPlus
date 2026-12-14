'use strict';
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { nativeCompanion } = require('./companion.cjs');

test('native mailbox only shows the verified app catalog and blocks unsafe switches', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-'));
  const emails = ['alpha@example.invalid', 'beta@example.invalid', 'expired@example.invalid'];
  let live = emails[0], busy = false, cancel = false, changes = 0;
  const instance = nativeCompanion({
    home,
    manager: () => ({
      getOverviewState: () => ({
        accounts: emails.map((email, i) => ({ email, hasRefreshToken:true, authInvalid:i === 2 })),
        activeAccountEmail: emails[0]
      }),
      switchActiveAccount: async (email, options) => {
        assert.equal(email, emails[1]);
        assert.ok(options.deferCredentialWrite && options.requiresClientRestart);
        assert.ok((await options.preCommitCheck()).ok);
        changes++;
        return { ok:true, restartPending:true };
      },
    }),
    status: async () => ({ email:live, cascadeModelConfigData: {clientModelConfigs:[
      { label:'Gemini 4 Neon', thinkingLevel:'MEDIUM' }, { label:'Gemini 4 Carbon' },
      { modelDisplayName:'Gemini 4 Hydrogen' }, { label:'Gemini 4 Carbon' },
      { modelId:'chat_test' }, { label:'Disabled', disabled:true }, { label:'internal@example.invalid' }
    ]}}),
    guard:async () => !busy, confirm:async () => !cancel,
    restart:() => assert.fail(),
  });
  instance.stop();
  t.after(() => {
    fs.rmdirSync(instance.dir);
    fs.rmdirSync(path.dirname(instance.dir));
    fs.rmdirSync(path.join(home,'.gemini'));
    fs.rmdirSync(home);
  });
  async function query(session=null, target=null, age=0) {
    const prefix=path.join(instance.dir, crypto.randomUUID().replaceAll('-',''));
    fs.writeFileSync(prefix+'.request', JSON.stringify({session,target,v:1,at:Date.now()-age}));
    await instance.poll();
    if (age) {
      assert.ok(!fs.existsSync(prefix+'.response'));
      fs.unlinkSync(prefix+'.request');
      return;
    }
    const raw = fs.readFileSync(prefix+'.response', 'utf8');
    assert.doesNotMatch(raw,/alpha|beta|expired|token|credential/i);
    const value = JSON.parse(raw);
    fs.unlinkSync(prefix+'.response');
    await instance.poll();
    assert.ok(!fs.existsSync(prefix+'.response'));
    fs.unlinkSync(prefix+'.request');
    return value;
  }
  const list = await query();
  assert.deepEqual(list.models,['Gemini 4 Neon (medium)','Gemini 4 Carbon','Gemini 4 Hydrogen']);
  const {session, accounts:[a,b,c]} = list;
  assert.equal(list.active,a.id);
  assert.equal(c.available,false);
  assert.equal((await query(session,c.id)).state,'stale');
  assert.equal((await query('0'.repeat(32),b.id)).state,'stale');
  await query(session,b.id,6000);
  live = emails[1];
  assert.equal((await query(session,b.id)).state,'stale');
  live = emails[0];
  busy=true;
  assert.equal((await query(session,b.id)).state,'busy');
  busy=false; cancel=true;
  assert.equal((await query(session,b.id)).state,'cancelled');
  cancel=false;
  const configDir=path.join(home,'.gemini','config');
  fs.mkdirSync(configDir);
  const config=path.join(configDir,'config.json');
  fs.writeFileSync(config,'{"gateway":{"enabled":true}}');
  assert.equal((await query(session,b.id)).state,'unavailable');
  fs.unlinkSync(config);
  fs.rmdirSync(configDir);
  assert.equal(changes,0);
  assert.equal((await query(session,b.id)).state,'pending');
  assert.equal(changes,1);
});
