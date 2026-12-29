//! Direct targets are resolved from saved Codex profiles, never from a same-named pool entry.
use super::{FingerprintOptions, FingerprintReport, GatewaySettings, RelayProfile};
use crate::gateway::{apply, route, store::GatewayStore};
use crate::settings::{BackendSettings, RelayMode, RelayProtocol, SettingsStore};
use crate::{native_auth, official_login};
use anyhow::{Context, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

fn profile<'a>(settings: &'a BackendSettings, id: &str) -> anyhow::Result<&'a RelayProfile> {
    let mut rows = settings.relay_profiles.iter().filter(|row| row.id == id);
    let row = rows.next().context("直连供应商已变更，请重新打开检测窗口")?;
    ensure!(rows.next().is_none() && !id.trim().is_empty(), "直连供应商标识无效");
    ensure!(row.relay_mode != RelayMode::Aggregate && id != apply::CODEX_GATEWAY_RELAY_ID,
        "请在单个直连供应商上检测模型");
    Ok(row)
}

fn models(row: &RelayProfile) -> Vec<String> {
    let mut list = route::chat_models(row);
    if list.is_empty() && official_login::is_official_login_profile(row) {
        let path = crate::relay_config::default_codex_home_dir().join("models_cache.json");
        if let Some(cache) = std::fs::read(path).ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        {
            for entry in cache["models"].as_array().into_iter().flatten() {
                if let Some(slug) = entry["slug"].as_str()
                    && entry["visibility"] != "hide" && !slug.trim().is_empty()
                    && !route::is_non_chat_model(slug) && !crate::gateway::images::is_image_model(slug)
                    && !list.iter().any(|id| id == slug)
                {
                    list.push(slug.to_owned());
                }
            }
        }
    }
    list
}

fn destination<'a>(settings: &'a BackendSettings, row: &'a RelayProfile, model: &'a str)
    -> anyhow::Result<(&'a RelayProfile, &'a str)>
{
    let Some(mapping) = row.model_routes.iter().find(|r| r.model.trim() == model) else {
        return Ok((row, model));
    };
    let target = profile(settings, mapping.target_relay_id.trim())?;
    ensure!(target.id != row.id && target.protocol == RelayProtocol::Responses,
        "当前模型路由不可用，请检查直连供应商设置");
    let upstream = mapping.target_model.trim();
    let upstream = if upstream.is_empty() { model } else { upstream };
    ensure!(!route::is_non_chat_model(upstream) && !crate::gateway::images::is_image_model(upstream),
        "请选择对话模型");
    Ok((target, upstream))
}

fn accounts(gateway: &GatewaySettings) -> Vec<RelayProfile> {
    gateway.providers.iter().flat_map(|p| p.relay.credential_views())
        .filter(|view| official_login::official_login_from_auth_contents(&view.auth_contents).is_some())
        .filter(|view| view.account_id.is_empty() || (!view.account_id.contains('~')
            && gateway.provider(&view.credential_ref()).is_none()))
        .collect()
}

fn account_default(row: &RelayProfile, saved: &[RelayProfile]) -> anyhow::Result<String> {
    let bound = row.official_account_ref.trim();
    if !bound.is_empty() {
        ensure!(saved.iter().any(|a| a.credential_ref() == bound), "绑定的官方账号已失效，请重新选择");
        return Ok(bound.to_string());
    }
    // 旧版快照只有在能确认所属身份时才使用，不借用另一个当前登录。
    ensure!(official_login::official_login_from_auth_contents(&row.auth_contents).is_some(),
        "请先绑定官方登录账号");
    if let Some(view) = saved.iter().find(|a| native_auth::same_account(&a.auth_contents, &row.auth_contents)) {
        return Ok(view.credential_ref());
    }
    ensure!(native_auth::account_scope(&row.auth_contents).is_some(), "无法确认官方账号，请先重新绑定");
    Ok(String::new())
}

// Opaque process-local revision. Never send raw profile contents, keys or tokens to the WebView.
fn revision(row: &RelayProfile, target: &RelayProfile, model: &str, saved: &[RelayProfile]) -> String {
    static SALT: OnceLock<uuid::Uuid> = OnceLock::new();
    let mut hash = Sha256::new();
    hash.update(SALT.get_or_init(uuid::Uuid::new_v4).as_bytes());
    for p in [row, target] {
        let mut snapshot = p.clone();
        if official_login::is_official_login_profile(p) {
            snapshot.auth_contents = native_auth::account_scope(&p.auth_contents).unwrap_or_default();
        }
        hash.update(serde_json::to_vec(&snapshot).unwrap_or_default());
        hash.update(p.base_url.as_bytes());
        hash.update(p.api_key.as_bytes());
        hash.update(crate::relay_proxy::proxy_for_relay(p).unwrap_or_default().as_bytes());
    }
    if official_login::is_official_login_profile(target) {
        for a in saved {
            hash.update(a.credential_ref().as_bytes());
            if let Some(scope) = native_auth::account_scope(&a.auth_contents) {
                hash.update(scope.as_bytes());
            } else {
                // Incomplete legacy identities must not compare equal after a credential replacement.
                hash.update(a.auth_contents.as_bytes());
            }
        }
    }
    hash.update(model.as_bytes());
    format!("{:x}", hash.finalize())
}

fn masked_label(view: &RelayProfile, index: usize) -> String {
    let email = native_auth::auth_email(&view.auth_contents).unwrap_or_default();
    let label = email.split_once('@').map(|(user, domain)| {
        format!("{}***@{domain}", user.chars().take(2).collect::<String>())
    }).unwrap_or_else(|| "ChatGPT".to_owned());
    format!("{} · {label}", index + 1)
}

pub fn describe(settings: &BackendSettings, gateway: &GatewaySettings, id: &str) -> anyhow::Result<Value> {
    let row = profile(settings, id)?;
    let saved = accounts(gateway);
    let mut choices = Vec::new();
    let mut invalid = None;
    for model in models(row) {
        let (target, upstream) = match destination(settings, row, &model) {
            Ok(resolved) => resolved,
            Err(error) => { invalid = Some(error); continue; }
        };
        let official = official_login::is_official_login_profile(target);
        let mut available = Vec::new();
        let mut default_id = String::new();
        if official {
            default_id = match account_default(target, &saved) {
                Ok(id) => id,
                Err(error) => { invalid = Some(error); continue; }
            };
            if default_id.is_empty() {
                available.push(json!({"id": "", "label": masked_label(target, 0)}));
            }
            for (index, account) in saved.iter().enumerate() {
                available.push(json!({"id": account.credential_ref(),
                    "label": masked_label(account, index + usize::from(default_id.is_empty()))}));
            }
        }
        let keys = if official { Vec::new() } else { apply::provider_keys(target) };
        choices.push(json!({
            "model": model, "upstream": upstream, "targetName": target.name, "official": official,
            "accounts": available, "accountId": default_id, "keys": keys,
            "revision": revision(row, target, &model, &saved),
        }));
    }
    if choices.is_empty() {
        return Err(invalid.unwrap_or_else(|| anyhow::anyhow!("没有可检测的对话模型，请先刷新该供应商的模型列表")));
    }
    Ok(json!({"id": id, "name": row.name, "choices": choices}))
}

fn resolve(settings: &BackendSettings, gateway: &GatewaySettings, id: &str, model: &str,
    expected: &str, options: &FingerprintOptions<'_>) -> anyhow::Result<(RelayProfile, String, String)>
{
    let row = profile(settings, id)?;
    ensure!(models(row).iter().any(|m| m == model), "模型已变更，请重新打开检测窗口");
    let (target, upstream) = destination(settings, row, model)?;
    let saved = accounts(gateway);
    ensure!(revision(row, target, model, &saved) == expected, "供应商配置已变更，请重新打开检测窗口");
    let mut relay = target.clone();
    relay.accounts.clear();
    relay.model_routes.clear(); // destination() has already resolved the explicit mapping.
    relay.gateway_proxy = Some(crate::relay_proxy::proxy_for_relay(target).unwrap_or_default());
    let key = if official_login::is_official_login_profile(target) {
        ensure!(options.key_id.is_none(), "官方登录不接受 API Key");
        let default = account_default(target, &saved)?;
        let selected = options.account_id.unwrap_or(&default);
        if !selected.is_empty() {
            let view = saved.iter().find(|a| a.credential_ref() == selected)
                .context("测试账号已变更，请刷新供应商列表")?;
            relay.official_account_ref = selected.to_string();
            relay = native_auth::resolve_profile_credentials(&relay)?;
            ensure!(native_auth::same_account(&relay.auth_contents, &view.auth_contents)
                || relay.auth_contents == view.auth_contents, "官方账号已变化，请重新选择");
            // 额度策略以凭据所属供应商为准，出站代理保持直连行的选择。
            relay.id.clone_from(&view.id);
            relay.account_id.clone_from(&view.account_id);
        } else {
            ensure!(default.is_empty(), "请先选择已绑定的官方账号");
        }
        ensure!(official_login::member_uses_official_login_transport(&relay), "当前官方登录凭据不可用");
        for alias in &saved {
            if native_auth::same_account(&relay.auth_contents, &alias.auth_contents) {
                super::super::quota::dispatch_decision(gateway, alias)?;
            }
        }
        String::new()
    } else {
        ensure!(options.account_id.is_none(), "API 直连不接受官方账号");
        ensure!(!relay.base_url.trim().is_empty()
            && !crate::relay_config::is_managed_relay_transport(&relay, &relay.base_url),
            "直连地址不可用，请检查供应商配置");
        // Never let mixed/API uploads use an unrelated official identity.
        relay.official_account_ref.clear();
        let selected = super::select_key(&mut relay, options.key_id)?;
        if let Some(id) = options.key_id {
            ensure!(!id.trim().is_empty() && selected == id, "测试 Key 已变更，请重新选择");
        }
        ensure!(relay.uses_no_auth() || !relay.api_key.trim().is_empty(), "请先配置直连供应商的 API Key");
        selected
    };
    Ok((relay, upstream.to_owned(), key))
}

pub async fn run(id: &str, model: &str, expected: &str, options: FingerprintOptions<'_>)
    -> anyhow::Result<FingerprintReport>
{
    let settings = SettingsStore::default().load()?;
    let gateway = GatewayStore::default().fingerprint_snapshot()?;
    let (relay, upstream, key) = resolve(&settings, &gateway, id, model, expected, &options)?;
    let guard = || {
        let latest = SettingsStore::default().load()?;
        let pool = GatewayStore::default().fingerprint_snapshot()?;
        resolve(&latest, &pool, id, model, expected, &options).map(|_| ())
    };
    let mut report = super::sample(&settings, &gateway, relay, upstream, key, &options,
        &super::default_cache_dir(), super::DEFAULT_DATA_SOURCES, Some(&guard)).await?;
    // Direct endpoints may echo request headers or private URLs in their error bodies.
    if !report.error.is_empty() { report.error = format!("指纹检测失败（{}）", report.category); }
    if !report.stopped.is_empty() { report.stopped = "已停止后续采样".to_string(); }
    for round in &mut report.rounds {
        if !round.error.is_empty() { round.error = format!("采样失败（HTTP {}）", round.http_status.unwrap_or(0)); }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::store::GatewayProvider;
    use crate::settings::{RelayApiKey, RelayModelRoute};

    fn fixture() -> (BackendSettings, GatewaySettings) {
        let relay = RelayProfile {
            id: "direct".into(), name: "direct".into(),
            relay_mode: RelayMode::PureApi, base_url: "https://direct.invalid/v1".into(),
            model_list: "example[128K]\ngpt-image-2".into(), api_key: "fixture-test-alpha".into(),
            api_keys: ["alpha", "beta"].map(|id| RelayApiKey {
                name: id.into(), id: id.into(), api_key: format!("fixture-test-{id}"),
            }).to_vec(),
            active_api_key_id: "alpha".into(), ..Default::default()
        };
        let mut pool = GatewaySettings::default();
        let mut shadow = relay.clone();
        shadow.base_url = "https://pool.invalid/v1".into();
        pool.providers.push(GatewayProvider::new(shadow, "test"));
        (BackendSettings { relay_profiles: vec![relay], ..Default::default() }, pool)
    }

    #[test]
    fn direct_identity_isolated_and_revision_checked() {
        let (mut settings, pool) = fixture();
        let meta = describe(&settings, &pool, "direct").unwrap();
        assert!(!meta.to_string().contains("fixture-test-alpha"));
        assert_eq!(meta["choices"].as_array().unwrap().len(), 1);
        let rev = meta["choices"][0]["revision"].as_str().unwrap();
        let options = FingerprintOptions { key_id: Some("beta"), ..Default::default() };
        let lookup = |s: &BackendSettings| resolve(s, &pool, "direct", "example", rev, &options);
        let (r, model, key) = lookup(&settings).unwrap();
        assert_eq!(r.base_url, "https://direct.invalid/v1");
        assert_eq!((model.as_str(), key.as_str()), ("example","beta"));
        assert_eq!(r.api_key, "fixture-test-beta");
        assert!(resolve(&settings, &pool, "direct", "unknown", rev, &options).is_err());
        assert!(resolve(&settings, &pool, "direct", "example", rev,
            &FingerprintOptions { account_id: Some("pool"), ..Default::default() }).is_err());
        settings.relay_profiles[0].api_keys[1].api_key = "rotated".into();
        assert!(lookup(&settings).is_err());
        settings.relay_profiles[0].relay_mode = RelayMode::Aggregate;
        assert!(describe(&settings, &pool, "direct").is_err());
    }

    #[test]
    fn explicit_model_route_uses_the_selected_destination() {
        let (mut settings, pool) = fixture();
        let mut target = settings.relay_profiles[0].clone();
        target.id = "target".into();
        target.name = "destination".into();
        settings.relay_profiles.push(target);
        settings.relay_profiles[0].model_routes.push(RelayModelRoute {
            model: "example".into(), target_model: "upstream".into(), target_relay_id: "target".into(),
        });
        let meta = describe(&settings, &pool, "direct").unwrap();
        let rev = meta["choices"][0]["revision"].as_str().unwrap();
        let (relay, name, _) = resolve(&settings, &pool, "direct", "example", rev, &Default::default()).unwrap();
        assert_eq!(relay.id, "target");
        assert_eq!(name, "upstream");
        settings.relay_profiles.pop();
        assert!(describe(&settings, &pool, "direct").is_err());
    }

    #[test]
    fn account_choices_require_the_saved_binding_and_do_not_expose_tokens() {
        let (mut settings, mut pool) = fixture();
        let row = &mut settings.relay_profiles[0];
        row.relay_mode = RelayMode::Official;
        row.official_account_ref = "b".into();
        assert!(describe(&settings, &pool, "direct").is_err());
        for id in ["a", "b"] {
            let account = RelayProfile {
                id: id.into(), relay_mode: RelayMode::Official,
                auth_contents: json!({"tokens": {"access_token": format!("mock-{id}"), "account_id": id}}).to_string(),
                ..Default::default()
            };
            pool.providers.push(GatewayProvider::new(account, "test"));
        }
        let meta = describe(&settings, &pool, "direct").unwrap();
        assert_eq!(meta["choices"][0]["accounts"].as_array().unwrap().len(), 2);
        assert_eq!(meta["choices"][0]["accountId"], "b");
        assert!(!meta.to_string().contains("mock-"));
        let rev = meta["choices"][0]["revision"].as_str().unwrap();
        assert!(resolve(&settings, &pool, "direct", "example", rev,
            &FingerprintOptions { account_id: Some("missing"), ..Default::default() }).is_err());
    }
}
