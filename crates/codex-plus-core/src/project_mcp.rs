//! Native MCP inspection and edits to user-owned configuration layers.
mod scope;
pub use scope::{McpScopeChange, change_scope, project_entry};

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use anyhow::Context;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::connect::app_server::{AppServerConfig, CodexAppServer};

/// Invoked by Codex only when a project config explicitly uses the desktop MCP bridge.
pub fn run_legacy_bridge(args: &[std::ffi::OsString]) -> anyhow::Result<i32> {
    let [server, python, source, project, state] = args else {
        anyhow::bail!("需要提供 MCP 名称、Python、源码、项目和状态目录")
    };
    anyhow::ensure!(server == "virtuoso" || server == "ledit", "不支持该项目 MCP");
    for path in [python, source, project, state] {
        anyhow::ensure!(Path::new(path).is_absolute(), "项目 MCP 需要绝对路径");
    }
    anyhow::ensure!(Path::new(python).is_file(), "找不到项目 MCP 的 Python 运行时");
    anyhow::ensure!(cfg!(windows), "项目 MCP 进程桥目前支持 Windows");
    let mut command = std::process::Command::new(python);
    command
        .args(["-I", "-B", "-c", include_str!("../../../assets/project-mcp/stdio.py")])
        .arg(server)
        .arg("--source").arg(source)
        .arg("--project").arg(project)
        .arg("--state").arg(state);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::windows_create_no_window());
    }
    let status = command.status().context("无法启动项目 MCP 的 Python 桥")?;
    Ok(status.code().unwrap_or(1))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSource {
    pub source: &'static str,
    pub source_path: Option<PathBuf>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpLayer {
    #[serde(flatten)]
    pub origin: McpSource,
    pub active: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveMcpEntry {
    pub id: String,
    #[serde(flatten)]
    pub origin: McpSource,
    pub project_root: Option<PathBuf>,
    pub enabled: bool,
    pub config: Value,
    pub sources: Vec<McpSource>,
    pub field_sources: Vec<McpFieldSource>,
    pub effective_config_hash: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpFieldSource {
    pub field: String,
    #[serde(flatten)]
    pub origin: McpSource,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveMcp {
    pub cwd: Option<PathBuf>,
    pub project_root: Option<PathBuf>,
    pub trust: &'static str,
    pub layers: Vec<McpLayer>,
    pub entries: Vec<EffectiveMcpEntry>,
    pub project_entries: Vec<ProjectMcpDeclaration>,
    pub provider_candidates: Vec<String>,
    pub plugin_declarations: Vec<crate::plugin_market::CachedMcpDeclaration>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMcpDeclaration {
    pub id: String,
    pub source_path: PathBuf,
    pub active: bool,
    pub enabled: bool,
    pub config: Value,
}

/// A disposable config-only client. Never start a thread, list MCP tools or
/// call reload here: the UI can refresh while a native conversation is active.
/// Falls back to direct TOML layer inspection if `codex app-server` cannot start.
pub async fn inspect(
    home: &Path,
    cwd: Option<PathBuf>,
    provider_config: &str,
) -> anyhow::Result<EffectiveMcp> {
    if let Some(path) = &cwd {
        anyhow::ensure!(path.is_absolute() && path.is_dir(), "请选择有效的绝对工作目录");
    }
    match inspect_via_app_server(home, cwd.clone(), provider_config).await {
        Ok(report) => Ok(report),
        Err(_) => inspect_static_toml(home, cwd, provider_config),
    }
}

async fn inspect_via_app_server(
    home: &Path,
    cwd: Option<PathBuf>,
    provider_config: &str,
) -> anyhow::Result<EffectiveMcp> {
    let work_dir = cwd.clone().or_else(|| home.parent().map(Path::to_path_buf))
        .context("找不到 Codex 工作目录")?;
    let executable = crate::settings::SettingsStore::default()
        .load()
        .ok()
        .map(|settings| settings.weixin_connect_codex_path.trim().to_string())
        .unwrap_or_default();
    let config = AppServerConfig {
        executable,
        work_dir,
        model: String::new(),
        reasoning_effort: String::new(),
        sandbox: "read-only".into(),
    };
    let mut server = tokio::time::timeout(
        std::time::Duration::from_secs(12),
        CodexAppServer::start_with_home(config, Some(home)),
    )
    .await
    .map_err(|_| anyhow::anyhow!("读取 Codex 配置超时"))?
    // Native diagnostics can contain lines of the original TOML.
    .map_err(|_| anyhow::anyhow!("无法启动 Codex 配置读取服务"))?;
    let result = server.api_request("config/read", json!({ "cwd": &cwd, "includeLayers": true })).await;
    server.close().await;
    let result = result.map_err(|_| anyhow::anyhow!("Codex 无法读取所选目录的配置，请检查全局及项目 TOML"))?;
    let mut report = from_config_read(&result, cwd, provider_config)?;
    report.plugin_declarations = crate::plugin_market::cached_mcp_declarations(
        home, &result["config"]["plugins"],
    );
    for entry in &mut report.entries {
        entry.sources.extend(report.plugin_declarations.iter()
            .filter(|plugin| plugin.enabled && plugin.id == entry.id)
            .map(|plugin| McpSource { source: "plugin", source_path: Some(plugin.source_path.clone()) }));
    }
    Ok(report)
}

/// Static TOML fallback when `codex app-server` is unavailable (e.g., CLI not installed
/// or shim invocation fails). Reads `~/.codex/config.toml` and `<project>/.codex/config.toml`
/// directly and builds the same `EffectiveMcp` report shape via `from_config_read`.
pub fn inspect_static_toml(
    home: &Path,
    cwd: Option<PathBuf>,
    provider_config: &str,
) -> anyhow::Result<EffectiveMcp> {
    if let Some(path) = &cwd {
        anyhow::ensure!(path.is_absolute() && path.is_dir(), "请选择有效的绝对工作目录");
    }
    let global_path = home.join("config.toml");
    let global_json = read_toml_as_json(&global_path, "全局 Codex 配置")?;
    let global_layer = json!({
        "name": { "type": "user", "file": global_path },
        "disabledReason": null,
        "config": global_json,
    });

    let mut layers = Vec::new();
    if let Some(cwd_path) = cwd.as_deref() {
        let root = project_root(cwd_path, std::slice::from_ref(&global_layer)).or_else(|| {
            cwd_path
                .join(".codex")
                .join("config.toml")
                .is_file()
                .then(|| cwd_path.to_path_buf())
        });
        let trust_for = |dir: &Path| -> Option<&str> {
            let projects = global_json.get("projects")?.as_object()?;
            let key = path_key(&dir.to_string_lossy());
            projects.iter().find_map(|(path, meta)| {
                (path_key(path) == key)
                    .then(|| meta.get("trust_level").and_then(Value::as_str))
                    .flatten()
            })
        };
        let root_trusted = [Some(cwd_path), root.as_deref()]
            .into_iter()
            .flatten()
            .find_map(trust_for)
            == Some("trusted");
        if let Some(root_dir) = root.as_deref() {
            for dir in cwd_path.ancestors().take_while(|dir| dir.starts_with(root_dir)) {
                let dot_codex = dir.join(".codex");
                let project_cfg = dot_codex.join("config.toml");
                if !project_cfg.is_file() {
                    continue;
                }
                let project_json = read_toml_as_json(&project_cfg, "项目 Codex 配置")?;
                let dir_trusted = trust_for(dir)
                    .map(|level| level == "trusted")
                    .unwrap_or(root_trusted);
                layers.push(json!({
                    "name": { "type": "project", "dotCodexFolder": dot_codex },
                    "disabledReason": if dir_trusted { Value::Null } else { json!("untrusted") },
                    "config": project_json,
                }));
            }
        }
    }
    layers.push(global_layer);

    let mut merged_servers = serde_json::Map::new();
    let mut origins = serde_json::Map::new();
    for layer in layers.iter().rev() {
        if !layer["disabledReason"].is_null() {
            continue;
        }
        let Some(servers) = layer["config"]["mcp_servers"].as_object() else {
            continue;
        };
        let layer_name = &layer["name"];
        for (id, def) in servers {
            if let Some(def_obj) = def.as_object() {
                let entry = merged_servers
                    .entry(id.clone())
                    .or_insert_with(|| Value::Object(serde_json::Map::new()));
                if let Some(target_obj) = entry.as_object_mut() {
                    for (field, val) in def_obj {
                        target_obj.insert(field.clone(), val.clone());
                        origins.insert(
                            format!("mcp_servers.{id}.{field}"),
                            json!({ "name": layer_name }),
                        );
                    }
                }
            }
        }
    }

    let mut merged_config = serde_json::Map::new();
    merged_config.insert("mcp_servers".into(), Value::Object(merged_servers));
    if let Some(plugins) = global_json.get("plugins") {
        merged_config.insert("plugins".into(), plugins.clone());
    }
    let response = json!({
        "config": Value::Object(merged_config),
        "origins": Value::Object(origins),
        "layers": layers,
    });
    let mut report = from_config_read(&response, cwd, provider_config)?;
    report.plugin_declarations = crate::plugin_market::cached_mcp_declarations(
        home, &response["config"]["plugins"],
    );
    for entry in &mut report.entries {
        entry.sources.extend(report.plugin_declarations.iter()
            .filter(|plugin| plugin.enabled && plugin.id == entry.id)
            .map(|plugin| McpSource { source: "plugin", source_path: Some(plugin.source_path.clone()) }));
    }
    Ok(report)
}

fn read_toml_as_json(path: &Path, label: &str) -> anyhow::Result<Value> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(_) => anyhow::bail!("无法读取{label}：{}", path.display()),
    };
    if text.trim().is_empty() {
        return Ok(json!({}));
    }
    let parsed: toml::Value = text
        .parse()
        .map_err(|_| anyhow::anyhow!("无法解析{label} TOML：{}", path.display()))?;
    serde_json::to_value(parsed).context("无法转换 TOML 配置为 JSON")
}

pub fn from_config_read(
    response: &Value,
    cwd: Option<PathBuf>,
    provider_config: &str,
) -> anyhow::Result<EffectiveMcp> {
    let layers = response["layers"].as_array().context("当前 Codex 未返回配置层")?;
    let config = response["config"].as_object().context("Codex 未返回有效配置")?;
    let sources: Vec<_> = layers.iter().map(|layer| McpLayer {
        origin: source(&layer["name"]),
        active: layer["disabledReason"].is_null(),
    }).collect();
    let root = cwd.as_ref().and_then(|cwd| project_root(cwd, layers));
    let trust = project_trust(cwd.as_deref(), root.as_deref(), layers, &sources);
    let project_entries = layers.iter().zip(&sources).filter_map(|(layer, source)| {
        if source.origin.source != "project" { return None; }
        let path = source.origin.source_path.as_ref()?;
        let servers = layer["config"]["mcp_servers"].as_object()?;
        Some(servers.iter().map(move |(id, config)| ProjectMcpDeclaration {
            id: id.clone(), source_path: path.clone(), active: source.active,
            enabled: config["enabled"].as_bool().unwrap_or(true), config: safe_config(config),
        }))
    }).flatten().collect();
    let provider_candidates: Vec<_> = provider_config.parse::<toml::Value>().ok()
        .and_then(|config| config.get("mcp_servers")?.as_table().map(|table| table.keys().cloned().collect()))
        .unwrap_or_default();
    let mut entries = Vec::new();
    if let Some(servers) = config.get("mcp_servers").and_then(Value::as_object) {
        for (id, definition) in servers {
            let stack: Vec<_> = layers.iter().zip(&sources)
                .filter(|(layer, _)| layer["config"]["mcp_servers"].get(id).is_some())
                .collect();
            let mut contributors: Vec<_> = stack.iter()
                .filter(|(_, layer)| layer.active)
                .map(|(_, layer)| layer.origin.clone()).collect();
            let origin = contributors.first().cloned()
                .unwrap_or(McpSource { source: "runtime", source_path: None });
            if provider_candidates.contains(id) {
                contributors.push(McpSource { source: "provider", source_path: None });
            }
            let prefix = format!("mcp_servers.{id}.");
            let field_sources = response["origins"].as_object().into_iter().flatten()
                .filter_map(|(key, metadata)| {
                    let key = key.strip_prefix(&prefix)?;
                    // Names under env/headers and all values stay inside the process.
                    let field = key.split('.').next()?;
                    Some(McpFieldSource { field: field.to_owned(), origin: source(&metadata["name"]) })
                }).collect();
            entries.push(EffectiveMcpEntry {
                id: id.clone(),
                origin,
                project_root: root.clone(),
                enabled: definition["enabled"].as_bool().unwrap_or(true),
                config: safe_config(definition),
                sources: contributors,
                field_sources,
                effective_config_hash: format!("{:x}", Sha256::digest(canonical_json(definition))),
            });
        }
    }
    Ok(EffectiveMcp {
        cwd, project_root: root, trust, layers: sources, entries, project_entries, provider_candidates,
        plugin_declarations: Vec::new(),
    })
}

fn source(name: &Value) -> McpSource {
    let (source, source_path) = match name["type"].as_str() {
        Some("project") => ("project", name["dotCodexFolder"].as_str().map(|path| Path::new(path).join("config.toml"))),
        Some("user") => ("global", name["file"].as_str().map(PathBuf::from)),
        Some("system" | "mdm" | "legacyManagedConfigTomlFromFile" | "legacyManagedConfigTomlFromMdm") => {
            ("system", name["file"].as_str().map(PathBuf::from))
        }
        _ => ("runtime", None),
    };
    McpSource { source, source_path }
}

fn project_root(cwd: &Path, layers: &[Value]) -> Option<PathBuf> {
    let default = json!([".git"]);
    let markers = layers.iter().find_map(|layer| {
        (layer["name"]["type"] != "project" && layer["disabledReason"].is_null())
            .then(|| layer["config"].get("project_root_markers")).flatten()
    }).unwrap_or(&default);
    let mut ancestors = cwd.ancestors();
    let markers = markers.as_array()?;
    if markers.is_empty() {
        return Some(cwd.to_owned());
    }
    ancestors.find(|directory| markers.iter().filter_map(Value::as_str).any(|marker| {
        // Markers are relative names, not arbitrary paths.
        let marker = Path::new(marker);
        marker.is_relative() && marker.components().all(|part| matches!(part, std::path::Component::Normal(_)))
            && directory.join(marker).exists()
    })).map(Path::to_path_buf).or_else(|| {
        layers.iter().rev().filter_map(|layer| {
            (layer["name"]["type"] == "project").then(|| {
                let directory = Path::new(layer["name"]["dotCodexFolder"].as_str()?);
                directory.parent().filter(|candidate| cwd.starts_with(candidate)).map(Path::to_path_buf)
            }).flatten()
        }).next()
    })
}

fn project_trust(cwd: Option<&Path>, root: Option<&Path>, layers: &[Value], sources: &[McpLayer]) -> &'static str {
    let Some(cwd) = cwd else { return "none" };
    let active: BTreeSet<_> = sources.iter().filter(|layer| layer.origin.source == "project").map(|layer| layer.active).collect();
    if active.len() == 2 { return "mixed"; }
    if active.contains(&true) { return "trusted"; }
    if active.contains(&false) { return "untrusted"; }
    for directory in [Some(cwd), root].into_iter().flatten() {
        let key = path_key(&directory.to_string_lossy());
        for layer in layers.iter().filter(|layer| layer["name"]["type"] != "project" && layer["disabledReason"].is_null()) {
            if let Some(projects) = layer["config"]["projects"].as_object() {
                for (path, metadata) in projects {
                    if path_key(path) == key {
                        match metadata["trust_level"].as_str() {
                            Some("trusted") => return "trusted",
                            Some("untrusted") => return "untrusted",
                            _ => {}
                        }
                    }
                }
            }
        }
    }
    if root.is_some() { "unknown" } else { "none" }
}

fn path_key(path: &str) -> String {
    if cfg!(windows) {
        let mut normalized = path.replace('/', "\\");
        if let Some(unc) = normalized.strip_prefix(r"\\?\UNC\") {
            normalized = format!(r"\\{unc}");
        } else if let Some(stripped) = normalized.strip_prefix(r"\\?\") {
            normalized = stripped.to_owned();
        }
        while normalized.len() > 3 && normalized.ends_with('\\') {
            normalized.pop();
        }
        normalized.to_lowercase()
    } else if path.len() > 1 {
        let trimmed = path.trim_end_matches('/');
        if trimmed.is_empty() { "/".to_owned() } else { trimmed.to_owned() }
    } else {
        path.to_owned()
    }
}

fn canonical_json(value: &Value) -> Vec<u8> {
    fn ordered(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let keys: BTreeSet<_> = map.keys().collect();
                Value::Object(keys.into_iter().map(|key| (key.clone(), ordered(&map[key]))).collect())
            }
            Value::Array(items) => Value::Array(items.iter().map(ordered).collect()),
            _ => value.clone(),
        }
    }
    serde_json::to_vec(&ordered(value)).expect("JSON value serializes")
}

fn safe_config(definition: &Value) -> Value {
    let mut view = json!({});
    for key in ["enabled", "startup_timeout_sec", "tool_timeout_sec", "required"] {
        if let Some(value) = definition.get(key) {
            view[key] = value.clone();
        }
    }
    if let Some(command) = definition["command"].as_str() {
        // Display the executable basename only. Arguments can contain tokens,
        // shell snippets, URL credentials, or arbitrary positional secrets.
        let basename = command.rsplit(['/', '\\']).next().unwrap_or_default();
        view["command"] = json!(if !basename.is_empty() && basename.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte)) {
            basename
        } else {
            "[redacted]"
        });
    }
    if let Some(args) = definition["args"].as_array().filter(|args| !args.is_empty()) {
        view["args"] = json!(format!("[{} redacted]", args.len()));
    }
    if let Some(url) = definition["url"].as_str() {
        view["url"] = match reqwest::Url::parse(url) {
            Ok(url) if matches!(url.scheme(), "http" | "https") => json!(url.origin().ascii_serialization()),
            _ => json!("[redacted]"),
        };
    }
    for key in ["env", "http_headers", "bearer_token_env_var", "env_http_headers"] {
        if definition.get(key).is_some() {
            view[key] = json!("[redacted]");
        }
    }
    view
}

#[cfg(test)]
mod tests {
    use super::run_legacy_bridge;
    #[test]
    fn rejects_incomplete_or_unknown_bridge_before_launching() {
        assert!(run_legacy_bridge(&[]).is_err());
        assert!(run_legacy_bridge(&["unknown", "python", "src", "project", "state"].map(Into::into)).is_err());
        assert!(run_legacy_bridge(&["ledit", "python", "src", "project", "state"].map(Into::into)).is_err());
    }
}
