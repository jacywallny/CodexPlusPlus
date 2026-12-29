//! AGY Desktop / CLI 共用 Enterprise Gateway。网关模式仅写本机令牌，直连须明确选择供应商。
//! 参考 CC Switch v4.0.53 的网关字段和菜单档位约定，存档和还原沿用 AgentStash。
use super::{AgentEnv, AgentSpec, AgentWire, FileSet, Wiring};
use serde_json::{Value, json};
use std::path::PathBuf;

mod direct;
pub mod native;
pub use direct::{direct_state, direct_supported, select_direct};
pub(crate) use direct::saved_direct_id;
#[cfg(windows)]
pub mod desktop;

fn path(env: &AgentEnv) -> PathBuf {
    env.home.join(".gemini/config/config.json")
}

pub const SPEC: AgentSpec = AgentSpec {
    id: "agy",
    preferences: super::Preferences::ReadOnly,
    name: "Antigravity",
    binary: "agy",
    wire: AgentWire::Gemini,
    detect: |env| env.has_binary("agy") || path(env).is_file()
        || env.home.join(".gemini/antigravity").is_dir(),
    config_path: path,
    write,
    hint: "接入前请先关闭 CC Switch 的 Antigravity 路由。接入或断开后完全退出并重新启动 Antigravity，CLI 请新开进程。",
};

/// AGY 按 @effort- 标记合并菜单。只在生成该客户端配置时展开，供应商和会话仍用系列 ID。
pub(super) fn project(
    wiring: &mut Wiring,
    gateway: &crate::gateway::store::GatewaySettings,
    binding: &crate::gateway::store::AgentBinding,
) {
    for entry in std::mem::take(&mut wiring.models) {
        let base = entry.id.rsplit('/').next().unwrap_or_default();
        if let Some((_, levels, _, _)) = crate::gemini_native::family(base)
            && let Some(default) = crate::gateway::route::model_entry_members(gateway, binding, &entry.id)
                .iter().find_map(|(relay, model)| crate::gemini_native::default_effort(relay, model))
        {
            if wiring.default_model == entry.id {
                wiring.default_model = format!("{}@effort-{default}", entry.id);
            }
            for level in levels {
                let mut item = entry.clone();
                item.id = format!("{}@effort-{level}", entry.id);
                wiring.models.push(item);
            }
        } else {
            wiring.models.push(entry);
        }
    }
}

pub(crate) fn split_choice(id: &str) -> Option<(String, String)> {
    let decoded = id.replace("%40effort-", "@effort-");
    let (model, effort) = decoded.rsplit_once("@effort-")?;
    let (_, levels, _, _) = crate::gemini_native::family(model.rsplit('/').next()?)?;
    levels.contains(&effort).then(|| (model.to_owned(), effort.to_owned()))
}

/// Resolve menu selections only after decoding and reserving the inbound request.
pub(crate) fn apply_menu_choice(model: &mut String, request: &mut Value) {
    let Some((base, effort)) = split_choice(model) else {
        *model = route_id(model);
        return;
    };
    *model = base;
    let Some(object) = request.as_object_mut() else { return };
    let key = if !object.contains_key("generationConfig") && object.contains_key("generation_config") {
        "generation_config"
    } else { "generationConfig" };
    let entry = object.entry(key).or_insert_with(|| json!({}));
    if !entry.is_object() {
        *entry = json!({});
    }
    let Some(config) = entry.as_object_mut() else { return };
    config.remove("thinking_config");
    config.insert("thinkingConfig".into(), json!({"thinkingLevel":effort, "includeThoughts":true}));
}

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
    write_config(env, wiring, set, false)
}

// AGY 2.40 将已知的 -medium 等后缀拆到 thinkingLevel，NaNLab 却按完整路径路由。
// 仅对已校验的 NaNLab 直连档位编码最后一个连字符，保留原 ID 用于标签、窗口和网关。
fn direct_id(root: &str, id: &str) -> String {
    if root.eq_ignore_ascii_case("https://sub.nanlabapi.top/antigravity")
        && crate::gemini_native::tier(id).is_some()
        && let Some((family, level)) = id.rsplit_once('-')
    {
        return format!("{family}%2D{level}");
    }
    id.to_owned()
}

fn write_config(env: &AgentEnv, wiring: &Wiring, set: &mut FileSet, direct: bool) -> anyhow::Result<()> {
    let model_id = |id: &str| if direct { direct_id(&wiring.root, id) } else { menu_id(id) };
    let config = set.json(&path(env))?;
    config.insert("gateway".into(), json!({
        "enabled": true, "url": wiring.root, "wireProtocol": "genai", "apiKey": wiring.token,
    }));
    let models: Vec<Value> = wiring.models.iter().map(|entry| {
        let mut item = json!({"modelId": model_id(&entry.id), "displayName": entry.display_name});
        if let Some(window) = entry.context_window {
            item["maxTokens"] = json!(window);
        }
        let choice = split_choice(&entry.id);
        let details = choice.as_ref().and_then(|(model, effort)| tier(&format!("{model}-{effort}")))
            .or_else(|| tier(&entry.id));
        // AGY 按 provider 识别编排/执行候选。只补已知 Gemini 系列的元数据，
        // 不改直连的 %2D、网关的 @effort- 或供应商自己的模型别名。
        if details.is_some() || crate::gemini_native::family(entry.id.rsplit('/').next().unwrap_or_default()).is_some() {
            item["provider"] = json!("google");
        }
        if let Some((family, level, window, limit)) = details {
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
        "defaultModelId": model_id(&wiring.default_model), "list": models,
    }));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::agents::ModelEntry;

    #[test]
    fn nanlab_direct_only_encodes_the_final_tier_separator() {
        let root = "https://sub.nanlabapi.top/antigravity";
        for family in ["neon", "carbon", "hydrogen"] {
            for level in ["low", "medium", "high", "xhigh"] {
                let id = format!("gemini-4-{family}-{level}");
                let encoded = direct_id(root, &id);
                if family == "carbon" && level == "xhigh" {
                    assert_eq!(encoded, id);
                } else {
                    assert_eq!(encoded, format!("gemini-4-{family}%2D{level}"));
                    assert_eq!(direct_id(root, &encoded), encoded);
                }
                assert_eq!(direct_id("https://example.test/antigravity", &id), id);
            }
        }
        assert_eq!(direct_id(root, "gemini-4-neon"), "gemini-4-neon");
        assert_eq!(direct_id(root, "other-high"), "other-high");
    }

    #[test]
    fn agy_nanlab_roles_keep_the_existing_wire_ids_and_unrelated_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let env = AgentEnv::at(tmp.path());
        let mut ids = Vec::new();
        for family in ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"] {
            for level in crate::gemini_native::family(family).unwrap().1 {
                ids.push(format!("{family}-{level}"));
            }
        }
        assert_eq!(ids.len(), 11);
        ids.extend(["gemini-helium-high", "gemini-helium-medium", "gemini-helium-low",
            "gemini-helium-xhigh", "other-high", "gemini-4-carbon-xhigh"].map(String::from));
        let wiring = Wiring {
            agent: "agy".into(), root: "https://sub.nanlabapi.top/antigravity".into(),
            token: "fixture".into(), default_model: "gemini-4-carbon-high".into(), small_model: ids[0].clone(),
            models: ids.iter().map(|id| ModelEntry {
                id: id.clone(), display_name: id.clone(), context_window: None,
                reasoning_levels: vec![], input_modalities: vec![], supports_reasoning: false,
                default_reasoning_level: None, max_output_tokens: None, provider: None,
            }).collect(),
        };
        let mut files = FileSet::new();
        files.json(&path(&env)).unwrap().insert("userSettings".into(), json!({"orchestratorModel":"keep"}));
        write_config(&env, &wiring, &mut files, true).unwrap();
        let cfg = files.json(&path(&env)).unwrap();
        assert_eq!(cfg["gateway"], json!({"enabled":true,"url":wiring.root,"apiKey":"fixture","wireProtocol":"genai"}));
        assert_eq!(cfg["models"]["defaultModelId"], "gemini-4-carbon%2Dhigh");
        assert_eq!(cfg["userSettings"]["orchestratorModel"], "keep");
        let list = cfg["models"]["list"].as_array().unwrap();
        assert_eq!(list.len(), ids.len());
        for (idx, (item, id)) in list.iter().zip(&ids).enumerate() {
            if idx < 11 {
                let (family, effort) = id.rsplit_once('-').unwrap();
                assert_eq!(item["provider"], "google");
                assert_eq!(item["modelId"], format!("{family}%2D{effort}"));
            } else {
                assert_eq!(item, &json!({"modelId":id, "displayName":id}));
            }
        }
    }

    #[test]
    fn agy_menu_effort_wins_without_rewriting_other_models_or_generation_options() {
        for key in ["generationConfig", "generation_config"] {
            let mut model = String::from("lab/gemini-4-neon%40effort-xhigh");
            let mut body = json!({(key):{"temperature":0.2,"thinking_config":{"thinking_level":"low"}}});
            apply_menu_choice(&mut model, &mut body);
            assert_eq!(model, "lab/gemini-4-neon");
            assert_eq!(body[key]["temperature"], 0.2);
            assert_eq!(body[key]["thinkingConfig"]["thinkingLevel"], "xhigh");
            assert!(body[key].get("thinking_config").is_none());
            let before = body.clone();
            let mut unknown = "other@effort-low".to_string();
            apply_menu_choice(&mut unknown, &mut body);
            assert_eq!(unknown, "other@effort-low");
            assert_eq!(before, body);
        }
    }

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
                reasoning_levels: Vec::new(), input_modalities: vec!["text".into(), "image".into()],
                supports_reasoning: false, default_reasoning_level: None, max_output_tokens: None, provider: None,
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
        assert_eq!(item["provider"], "google");
        assert_eq!(item["modelId"], "lab/gemini-4-neon-xhigh@effort-xhigh");
        assert_eq!(item["maxTokens"], 524288);
        assert_eq!(item["maxOutputTokens"], 65536);
        assert_eq!(item["supportsImages"], true);
        assert_eq!(route_id(item["modelId"].as_str().unwrap()), model);
        assert_eq!(route_id("other@effort-low"), "other@effort-low");
        assert_eq!(split_choice("lab/gemini-4-neon%40effort-xhigh"), Some(("lab/gemini-4-neon".into(), "xhigh".into())));
        assert!(split_choice("gemini-4-carbon@effort-xhigh").is_none());
    }
}
