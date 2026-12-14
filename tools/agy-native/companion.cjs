// Optional Windows companion. Loaded by the Context Viewer plugin, never by a webview.
'use strict';
function nativeCompanion({ home, manager, status, guard, confirm, restart, onError = () => {} }) {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const dir = path.join(home, '.gemini', 'antigravity', 'codex-plus-native-v1');
  const config = path.join(home, '.gemini', 'config', 'config.json');
  const session = crypto.randomBytes(16).toString('hex');
  const normalize = value => String(value || '').trim().toLowerCase();
  const tag = value => crypto.createHash('sha256').update('agy-native-v1/' + normalize(value)).digest('hex').slice(0, 32);
  function label(email) {
    const [name, domain] = normalize(email).split('@');
    return name.slice(0, 2) + '***' + name.slice(-1) + '@' + domain;
  }
  function nativeMode() {
    try {
      const gateway = JSON.parse(fs.readFileSync(config, 'utf8').replace(/^\uFEFF/, '')).gateway;
      return gateway == null || gateway.enabled === false;
    } catch (e) { return e.code === 'ENOENT'; }
  }
  function models(user) {
    const configs = user?.cascadeModelConfigData?.clientModelConfigs;
    if (!Array.isArray(configs)) return [];
    const names = new Set();
    for (const c of configs) {
      if (!c || c.disabled || c.unavailable || c.isUnavailable || c.enabled === false ||
          c.isHistorical || c.deprecated || c.status === 'unavailable') continue;
      let text = [c.label, c.modelDisplayName, c.displayName, c.modelId].find(x => typeof x === 'string' && x.trim());
      if (!text || /[@\x00-\x1f]|^(?:chat_|tab_|MODEL_PLACEHOLDER_)/i.test(text)) continue;
      text = text.trim();
      const effort = String(c.effort || c.thinkingLevel || '').toLowerCase().replace(/^thinking_level_/, '');
      if (/^(low|medium|high|xhigh|extra|ultra|max|minimal)$/.test(effort) &&
          !text.toLowerCase().includes(effort)) text += ' (' + effort + ')';
      if (Buffer.byteLength(text) <= 160) names.add(text);
    }
    return [...names].slice(0, 128);
  }
  const empty = state => ({ state, session, accounts: [], active: '', models: [] });
  const valid = id => typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
  let switching = false;
  async function handle(request, present) {
    if (!nativeMode()) return empty('unavailable');
    const listing = request.target === null && request.session === null;
    if (!listing && (request.session !== session || !valid(request.target))) return empty('stale');
    if (switching) return empty('busy');
    const user = await status();
    if (!user?.email) return empty('unavailable');
    const mgr = manager();
    let view = mgr.getOverviewState();
    if (view.autoSwitchStatus?.lastResult?.restartPending) {
      if (!listing) return empty('busy');
      await mgr.detectCurrentActiveAccount();
      view = mgr.getOverviewState();
      if (view.autoSwitchStatus?.lastResult?.restartPending) return empty('pending');
      if (!view.autoSwitchStatus?.lastResult?.verifiedEffective) return empty('failed');
    }
    if (view.switchInProgress || mgr.isSwitchInFlight?.()) return empty('busy');
    const current = normalize(user.email);
    const entries = view.accounts.filter(a => /^[^\s@]+@[a-z0-9.-]+$/i.test(a.email) && Buffer.byteLength(a.email) < 90);
    const available = a => a.hasRefreshToken && !a.authInvalid;
    if (listing) {
      const accounts = entries.map(a => ({ id: tag(a.email), label: label(a.email), available: !!available(a) }));
      if (!accounts.some(a => a.id === tag(current))) {
        accounts.unshift({ id: tag(current), label: label(current), available: false });
      }
      return { state: 'ready', session, active: tag(current), accounts, models: models(user) };
    }
    const target = entries.find(a => tag(a.email) === request.target);
    if (!target || !available(target) || tag(current) === request.target || !present()) return empty('stale');
    if (normalize(view.activeAccountEmail) !== current) return empty('stale');
    switching = true;
    try {
      const safe = async () => present() && nativeMode() && await guard()
        && normalize((await status())?.email) === current && present();
      if (!await safe()) return empty('busy');
      if (!await confirm(target.email)) return empty('cancelled');
      if (!await safe()) return empty('busy');
      const result = await mgr.switchActiveAccount(target.email, {
        deferCredentialWrite: true,
        requiresClientRestart: true,
        restartClient: restart,
        preCommitCheck: async () => (await safe() ? { ok: true } : { ok: false, reason: 'host_changed' }),
      });
      return empty(result.ok && result.restartPending ? 'pending' :
        result.busy || result.deferred ? 'busy' : result.cancelled ? 'cancelled' : 'failed');
    } finally { switching = false; }
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(dir).isSymbolicLink()) throw Error('Invalid native mailbox');
  const seen = new Map();
  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      for (const [id, at] of seen) if (Date.now() - at > 125000) seen.delete(id);
      for (const name of fs.readdirSync(dir)) {
        if (!/^[0-9a-f]{32}\.request$/.test(name) || seen.has(name)) continue;
        const file = path.join(dir, name);
        const answer = file.slice(0, -8) + '.response';
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.size > 512 || stat.isSymbolicLink()) continue;
          const raw = fs.readFileSync(file, 'utf8');
          const request = JSON.parse(raw);
          const age = Date.now() - request.at;
          if (request.v !== 1 || !Number.isSafeInteger(request.at) || age < -500 || age > 5000) continue;
          seen.set(name, Date.now());
          const present = () => {
            try { return Date.now() - request.at < (request.target ? 95000 : 7900) && fs.readFileSync(file, 'utf8') === raw; }
            catch { return false; }
          };
          let reply;
          try { reply = await handle(request, present); }
          catch { reply = empty('failed'); }
          if (!present()) continue;
          fs.writeFileSync(answer + '.new', JSON.stringify(reply), { flag: 'wx', mode: 0o600 });
          fs.renameSync(answer + '.new', answer);
        } catch (err) { if (err.code !== 'ENOENT') onError('mailbox'); }
      }
    } catch { onError('poll'); }
    finally { polling = false; }
  }
  const timer = setInterval(poll, 300);
  timer.unref();
  return { stop: () => clearInterval(timer), poll, dir };
}
module.exports = { nativeCompanion };
