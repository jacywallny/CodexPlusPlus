//! AGY Desktop / CLI 共用 Enterprise Gateway。只把本机网关令牌交给 AGY。
//! 参考 CC Switch v4.0.53 的网关字段和菜单档位约定，存档和还原沿用 AgentStash。
use super::{AgentEnv, AgentSpec, AgentWire, FileSet, Wiring};
use serde_json::{Value, json};
use std::path::PathBuf;

fn path(env: &AgentEnv) -> PathBuf {
    env.home.join(".gemini/config/config.json")
}

pub const SPEC: AgentSpec = AgentSpec {
    id: "agy",
    name: "Antigravity Desktop / CLI",
    binary: "agy",
    wire: AgentWire::Gemini,
    detect: |env| env.has_binary("agy") || path(env).is_file()
        || env.home.join(".gemini/antigravity").is_dir(),
    config_path: path,
    write,
    hint: "接入前请先关闭 CC Switch 的 Antigravity 路由。接入或断开后完全退出并重新启动 Antigravity，CLI 请新开进程。",
};

fn tier(id: &str) -> Option<(&'static str, &'static str, u64, u64)> {
    crate::gemini_native::tier(id.rsplit('/').next()?)
}

fn menu_id(id: &str) -> String {
    match tier(id) {
        Some((_, level, _, _)) => format!("{id}@effort-{}", level.to_ascii_lowercase()),
        None => id.to_owned(),
    }
}

/// 只剥离自己附加且与真实模型档位匹配的标记，保留供应商前缀和上游完整 ID。
pub(crate) fn route_id(id: &str) -> String {
    let decoded = id.replace("%40effort-", "@effort-");
    if let Some((model, _)) = decoded.rsplit_once("@effort-")
        && menu_id(model) == decoded
    {
        return model.to_owned();
    }
    id.to_owned()
}

fn write(env: &AgentEnv, wiring: &Wiring, set: &mut FileSet) -> anyhow::Result<()> {
    let config = set.json(&path(env))?;
    config.insert("gateway".into(), json!({
        "enabled": true, "url": wiring.root, "wireProtocol": "genai", "apiKey": wiring.token,
    }));
    let models: Vec<Value> = wiring.models.iter().map(|entry| {
        let mut item = json!({"modelId": menu_id(&entry.id), "displayName": entry.display_name});
        if let Some(window) = entry.context_window {
            item["maxTokens"] = json!(window);
        }
        if let Some((family, level, window, limit)) = tier(&entry.id) {
            let label = match level {
                "LOW" => "Low", "MEDIUM" => "Medium", "HIGH" => "High", _ => "XHigh",
            };
            let prefix = entry.id.rsplit_once('/').map_or("", |(p, _)| p);
            let name = if prefix.is_empty() { String::new() } else { format!("{prefix} / ") };
            item["displayName"] = json!(format!("{name}Gemini 4 {family} ({label})"));
            item["maxTokens"] = json!(entry.context_window.unwrap_or(window));
            item["maxOutputTokens"] = json!(limit);
            item["supportsImages"] = json!(true);
        }
        item
    }).collect();
    config.insert("models".into(), json!({
        "defaultModelId": menu_id(&wiring.default_model), "list": models,
    }));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::agents::ModelEntry;

    #[test]
    fn gemini_native_agy_projection_and_round_trip() {
        let tmp = tempfile::tempdir().unwrap();
        let env = AgentEnv::at(tmp.path());
        let model = "lab/gemini-4-neon-xhigh";
        let wiring = Wiring {
            agent: "agy".into(), root: "http://127.0.0.1:4567/gw/agy".into(),
            token: "local-token".into(), default_model: model.into(), small_model: model.into(),
            models: vec![ModelEntry {
                id: model.into(), display_name: model.into(), context_window: None,
                reasoning_levels: Vec::new(),
            }],
        };
        let mut files = FileSet::new();
        files.json(&path(&env)).unwrap().insert("plugins".into(), json!({"keep": true}));
        write(&env, &wiring, &mut files).unwrap();
        let config = files.json(&path(&env)).unwrap();
        assert_eq!(config["plugins"]["keep"], true);
        assert_eq!(config["gateway"]["apiKey"], "local-token");
        assert_eq!(config["gateway"]["wireProtocol"], "genai");
        let item = &config["models"]["list"][0];
        assert_eq!(item["modelId"], config["models"]["defaultModelId"]);
        assert_eq!(item["maxTokens"], 524288);
        assert_eq!(item["maxOutputTokens"], 65536);
        assert_eq!(item["supportsImages"], true);
        assert_eq!(route_id(item["modelId"].as_str().unwrap()), model);
        assert_eq!(route_id("other@effort-low"), "other@effort-low");
    }
}
