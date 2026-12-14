// Make a separate Context Viewer staging copy. Does not install, start or replace AGY.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { nativeCompanion } = require('./companion.cjs');

function bindNativeAccounts(win) {
  if (process.platform !== 'win32' || !accountSwitchStartupReady || !isHostVersionAtLeast('2.34.0')) return;
  const env = bindNativeAccounts;
  if (env.win && !env.win.isDestroyed?.()) return;
  env.win = win;
  env.service?.stop();
  const sender = () => {
    const wc = getWindowWebContents(env.win);
    if (!wc || wc.isDestroyed?.() || !isLocalMainFrameSender({ sender: wc, senderFrame: wc.mainFrame })) throw Error('No active AGY window');
    return wc;
  };
  const origin = () => new URL(sender().getURL()).origin;
  env.service = nativeCompanion({
    home: os.homedir(),
    manager: () => require('./meter-accounts').getSharedAccountsManager({ origin: origin(), getLiveOrigins: getActiveHubWindowOrigins }),
    status: async () => {
      const api = await require('./local-api').connectOrigin(origin());
      return (await api.call('GetUserStatus', {}))?.userStatus;
    },
    guard: async () => {
      if (countOpenHostWindows() !== 1 || !app?.relaunch || !app?.quit) return false;
      const state = await Promise.race([
        sender().executeJavaScript('window.__AGContextMeter?.getLiveAutoSwitchGuardState?.() || null', true),
        new Promise(resolve => setTimeout(() => resolve(null), 1500)),
      ]);
      return state?.isGenerating === false && state.hasComposerDraft === false && state.hasRuleDraft === false;
    },
    confirm: async email => {
      const { dialog } = require('electron');
      const zh = /^zh/i.test(app.getLocale?.() || '');
      const result = await dialog.showMessageBox({
        type: 'question', defaultId: 1, cancelId: 1,
        buttons: zh ? ['切换并重启', '取消'] : ['Switch and restart', 'Cancel'],
        message: zh ? '切换 AGY 的 Google 账号并重启？' : 'Switch AGY Google account and restart?',
        detail: (zh ? '来自本机的切换请求\n' : 'Local account switch request\n') + email,
      });
      return result.response === 0;
    },
    restart: request => {
      const wc = sender();
      return restartHostForAccountSwitch({ sender: wc, senderFrame: wc.mainFrame }, request);
    },
  });
}

function prepare(source, destination) {
  const from = fs.realpathSync(source);
  const to = path.resolve(destination);
  assert(!fs.existsSync(to) && !to.toLowerCase().startsWith(from.toLowerCase() + path.sep));
  assert.equal(JSON.parse(fs.readFileSync(path.join(from, 'package.json'))).version, '0.9.5');
  const check = (file, expected) => {
    const buffer = fs.readFileSync(path.join(from, file));
    assert.equal(crypto.createHash('sha256').update(buffer).digest('hex'), expected);
    return buffer.toString('utf8');
  };
  const sourceText = check('meter-main.js', 'a1003c4520f06009797bdcc21813200a805cbebe9516be19e696478619c5febd');
  check('meter-accounts.js', '808adeea83d930e74b57bb02230334ac3c9aefd04936ceede7349ace08b86878');
  const at = "logDiagnostic('install:win_called',";
  assert.equal(sourceText.split(at).length, 2);
  const combined = sourceText.replace(at, "try { bindNativeAccounts(win); } catch { logDiagnostic('native:unavailable', {}); }\n  " + at)
    + '\n' + nativeCompanion.toString() + '\n' + bindNativeAccounts.toString() + '\n';
  new (require('node:vm').Script)(combined);
  fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false,
    filter: file => !fs.lstatSync(file).isSymbolicLink() });
  fs.writeFileSync(path.join(to, 'meter-main.js'), combined);
}
if (require.main === module) prepare(process.argv[2], process.argv[3]);
module.exports = { prepare };
