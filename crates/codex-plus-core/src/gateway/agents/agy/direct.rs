//! 直连只把选中的一个 Key 和真实模型名写给 AGY。与本地网关的还原记录分开。
use super::{AgentEnv, FileSet, Wiring, path, write_config};
use crate::gateway::{agents::{ModelEntry, connect, files}, apply::ApplyContext, restore, store::GatewayProvider};
use crate::settings::{RelayMode, RelayProtocol};
use anyhow::{Context, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

fn direct_wiring(provider: &GatewayProvider) -> anyhow::Result<Wiring> {
    let relay = &provider.relay;
    ensure!(provider.available_to("agy") && provider.enabled && relay.protocol == RelayProtocol::GeminiNative
        && relay.relay_mode == RelayMode::PureApi && !relay.uses_no_auth()
        && crate::gateway::accounts::relay_account_kind(relay).is_none(),
        "直连需要已启用的 Gemini API Key 供应商");
    ensure!(relay.custom_headers.is_empty() && provider.proxy.trim().is_empty(),
        "自定义请求头或供应商独立代理需要使用网关");
    let token = relay.selected_api_key().map(|k| k.api_key.trim()).filter(|s| !s.is_empty())
        .unwrap_or_else(|| relay.api_key.trim());
    ensure!(!token.is_empty(), "请先设置 API Key");
    let base = relay.base_url.trim().trim_end_matches('/');
    let root = base.strip_suffix("/v1beta").unwrap_or(base);
    let url = reqwest::Url::parse(root).context("Gemini 根地址无效")?;
    ensure!(!root.ends_with("/v1") && !connect::mentions_gateway(root, "agy")
        && (url.scheme() == "https" || (url.scheme() == "http"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))),
        "AGY 直连需要 HTTPS 的 Gemini 根地址或 /v1beta，本机回环可用 HTTP");
    let mut models = Vec::new();
    let mut preferred = String::new();
    for slug in crate::gateway::route::chat_models(relay) {
        let default = crate::gemini_native::wire_model(relay, &slug, None);
        if preferred.is_empty() || slug == relay.model { preferred = default; }
        let ids = if let Some((_, levels, _, _)) = crate::gemini_native::family(&slug)
            && crate::gemini_native::default_effort(relay, &slug).is_some()
        {
            levels.iter().map(|l| format!("{slug}-{l}")).collect()
        } else { vec![slug.clone()] };
        for raw_id in ids {
            let id = raw_id.strip_prefix("models/").unwrap_or(&raw_id).to_string();
            crate::gemini_native::endpoint(root, &id, true)?;
            if models.iter().any(|m: &ModelEntry| m.id == id) { continue; }
            models.push(ModelEntry {
                display_name: id.clone(),
                context_window: provider.model_windows.get(&id).copied()
                    .or_else(|| provider.model_windows.get(&slug).copied())
                    .or(provider.context_window),
                id,
                reasoning_levels: Vec::new(),
                input_modalities: Vec::new(),
                supports_reasoning: false,
                default_reasoning_level: None,
                max_output_tokens: None,
                provider: None,
            });
        }
    }
    ensure!(!models.is_empty(), "请先为供应商配置可用的聊天模型");
    Ok(Wiring { agent: "agy".into(), root: root.into(), token: token.into(),
        default_model: preferred.clone(), small_model: preferred, models })
}

#[derive(Deserialize, Serialize)]
struct Saved {
    before: Map<String, Value>,
    id: String,
    fingerprint: String,
}

fn fields(doc: &Map<String, Value>) -> Map<String, Value> {
    ["gateway", "models"].into_iter().filter_map(|key|
        doc.get(key).map(|value| (key.to_owned(), value.clone()))).collect()
}

fn fingerprint(doc: &Map<String, Value>) -> String {
    let mut data = Value::Object(fields(doc));
    data.sort_all_objects();
    format!("{:x}", Sha256::digest(data.to_string().as_bytes()))
}

fn checked(doc: &Map<String, Value>, backup: &Path) -> anyhow::Result<Option<Saved>> {
    if backup.try_exists()? {
        let saved: Saved = restore::load_stash(backup).context("AGY 直连备份无法读取")?;
        ensure!(saved.fingerprint == fingerprint(doc), "AGY 连接配置已被外部修改，请先核对配置和备份");
        return Ok(Some(saved));
    }
    ensure!(doc.get("gateway").is_none_or(|g| g.is_null() || g.get("enabled") == Some(&Value::Bool(false))),
        "检测到其他工具或旧网关的配置，请先在原工具中断开");
    Ok(None)
}

fn backup_path(ctx: &ApplyContext) -> std::path::PathBuf {
    ctx.backup_root.join("agy-before-direct.json")
}

/// 与实际写入使用同一校验，界面只收到布尔值。
pub fn direct_supported(provider: &GatewayProvider) -> bool {
    direct_wiring(provider).is_ok()
}

/// 接入网关后，断开时仍可能还原之前的直连供应商。
pub(crate) fn saved_direct_id(ctx: &ApplyContext) -> anyhow::Result<Option<String>> {
    let backup = backup_path(ctx);
    if !backup.try_exists()? {
        return Ok(None);
    }
    let saved: Saved = restore::load_stash(&backup).context("AGY 直连备份无法读取")?;
    Ok(Some(saved.id))
}

/// 只回传状态和供应商 ID，不把 AGY 文件内容交给前端。
pub fn direct_state(ctx: &ApplyContext) -> (&'static str, Option<String>) {
    let mut set = FileSet::new();
    match set.json(&path(&ctx.agent_env)).and_then(|doc| checked(doc, &backup_path(ctx))) {
        Ok(None) => ("native", None),
        Ok(Some(saved)) => ("provider", Some(saved.id)),
        Err(_) => ("external", None),
    }
}

fn switch(env: &AgentEnv, backup: &Path, target: Option<(&str, Wiring)>) -> anyhow::Result<()> {
    let mut set = FileSet::new();
    let doc = set.json(&path(env))?;
    let old = checked(doc, backup)?;
    let next = if let Some((id, wiring)) = target {
        let before = old.as_ref().map(|v| v.before.clone()).unwrap_or_else(|| fields(doc));
        write_config(env, &wiring, &mut set, true)?;
        Some(Saved { before, id: id.into(), fingerprint: fingerprint(set.json(&path(env))?) })
    } else {
        let saved = old.as_ref().context("未使用 Codex++ 直连供应商")?;
        doc.remove("gateway");
        doc.remove("models");
        doc.extend(saved.before.clone());
        None
    };
    let changes = set.changes()?;
    if let Some(saved) = &next { restore::save_stash(backup, saved)?; }
    for change in changes {
        let write = (|| -> anyhow::Result<()> {
            ensure!(restore::read_optional(&change.path)? == change.before, "AGY 配置刚刚发生变化，请重试");
            files::write_file(&change.path, change.after.as_deref())
        })();
        if let Err(error) = write {
            if let Some(previous) = old { restore::save_stash(backup, &previous)?; }
            else { restore::remove_stash(backup); }
            return Err(error);
        }
    }
    if next.is_none() { restore::remove_stash(backup); }
    Ok(())
}

pub fn select_direct(ctx: &ApplyContext, id: Option<&str>) -> anyhow::Result<()> {
    let _guard = crate::gateway::apply::AGENT_CONFIG_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    ctx.gateway.update(|gateway| {
        ensure!(!gateway.bindings.get("agy").is_some_and(|b| b.enabled)
            && !connect::recorded(ctx, &super::SPEC), "请先预览并断开 AGY 网关");
        let target = match id {
            None => None,
            Some(id) => {
                let provider = if gateway.independent_pools {
                    gateway.agy_direct_providers.iter().find(|p| p.relay.id == id)
                } else {
                    gateway.provider(id)
                };
                Some((id, direct_wiring(provider.context("直连供应商不存在")?)?))
            }
        };
        switch(&ctx.agent_env, &backup_path(ctx), target)
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn independent_direct_crud_and_switch_survive_gateway_deletion() {
        use crate::gateway::{apply, store::GatewayStore};
        let tmp = tempfile::tempdir().unwrap();
        let mut ctx = ApplyContext::default_paths(57321);
        ctx.gateway = GatewayStore::at(tmp.path().join("gateway.json"));
        ctx.backup_root = tmp.path().join("backup");
        ctx.agent_env = AgentEnv::at(tmp.path());
        ctx.gateway.separate_provider_pools().unwrap();
        let mut input = apply::ProviderInput {
            name: "Gemini fixture".into(),
            base_url: "https://example.test".into(),
            keys: vec!["fixture".into()],
            protocol: RelayProtocol::GeminiNative,
            model: "gemini-4-neon".into(),
            model_list: "gemini-4-neon".into(),
            ..Default::default()
        };
        apply::manage_agy_direct(&ctx, "create", "", Some(&input)).unwrap();
        let direct = ctx.gateway.load().unwrap().agy_direct_providers.remove(0);
        let id = direct.relay.id.clone();
        let pool = apply::copy_direct_to_pool(&ctx.gateway, direct.relay, "agy:direct-import:test", None).unwrap();
        input.name = "Edited".into();
        apply::manage_agy_direct(&ctx, "edit", &id, Some(&input)).unwrap();
        apply::manage_agy_direct(&ctx, "toggle", &id, None).unwrap();
        let saved = ctx.gateway.load().unwrap();
        assert_eq!(saved.agy_direct_providers[0].relay.name, "Edited");
        assert!(!saved.agy_direct_providers[0].enabled);
        assert!(saved.providers[0].enabled);
        assert_eq!(saved.providers[0].relay.name, "Gemini fixture");
        assert!(!saved.providers[0].available_to("codex"));
        apply::manage_agy_direct(&ctx, "toggle", &id, None).unwrap();
        files::write_file(&path(&ctx.agent_env), Some("{}")).unwrap();
        select_direct(&ctx, Some(&id)).unwrap();
        apply::delete_provider(&ctx.gateway, &pool).unwrap();
        assert_eq!(direct_state(&ctx), ("provider", Some(id.clone())));
        assert!(apply::manage_agy_direct(&ctx, "delete", &id, None).is_err());
        select_direct(&ctx, None).unwrap();
        apply::manage_agy_direct(&ctx, "delete", &id, None).unwrap();
        assert!(ctx.gateway.load().unwrap().agy_direct_providers.is_empty());
    }

    #[test]
    fn agy_direct_switch_restore_and_external_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let env = AgentEnv::at(tmp.path());
        let backup = tmp.path().join("backup.json");
        let file = path(&env);
        files::write_file(&file, Some(r#"{"plugins":{"keep":true},"models":{"old":1}}"#)).unwrap();
        let mut p: GatewayProvider = serde_json::from_value(json!({"relay": {
            "id":"test","name":"Test","protocol":"geminiNative","relayMode":"pureApi",
            "modelList":"gemini-4-neon","model":"gemini-4-neon"
        }})).unwrap();
        p.relay.base_url = "https://example.test/antigravity/v1beta".into();
        p.relay.api_key = "fixture".into();
        p.relay.model_metadata = r#"{"gemini-4-neon":{"codex_plus_agy":true}}"#.into();
        assert!(direct_supported(&p));
        p.proxy = "http://localhost:8000".into();
        assert!(!direct_supported(&p));
        p.proxy.clear();
        let wiring = direct_wiring(&p).unwrap();
        assert_eq!(wiring.root, "https://example.test/antigravity");
        assert_eq!(wiring.models.len(), 4);
        switch(&env, &backup, Some(("a", wiring))).unwrap();
        let read = || files::parse_jsonc(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(read()["models"]["defaultModelId"], "gemini-4-neon-medium");
        p.relay.base_url = "https://sub.nanlabapi.top/antigravity/v1beta".into();
        switch(&env, &backup, Some(("lab", direct_wiring(&p).unwrap()))).unwrap();
        let config = read();
        assert_eq!(config["models"]["defaultModelId"], "gemini-4-neon%2Dmedium");
        assert_eq!(config["models"]["list"][1]["modelId"], config["models"]["defaultModelId"]);
        assert_eq!(config["models"]["list"][1]["displayName"], "Gemini 4 Neon (Medium)");
        p.relay.base_url = "https://another.test".into();
        switch(&env, &backup, Some(("b", direct_wiring(&p).unwrap()))).unwrap();
        assert_eq!(read()["gateway"]["url"], "https://another.test");
        let mut doc = read();
        doc["plugins"]["added"] = json!(true);
        files::write_file(&file, Some(&doc.to_string())).unwrap();
        switch(&env, &backup, None).unwrap();
        assert_eq!(read(), json!({"plugins":{"keep":true,"added":true},"models":{"old":1}}));
        files::write_file(&file, Some(&doc.to_string())).unwrap();
        assert!(switch(&env, &backup, Some(("a", direct_wiring(&p).unwrap()))).is_err());
        p.relay.protocol = RelayProtocol::Responses;
        assert!(direct_wiring(&p).is_err());
    }
}
