//! AGY 2.40 本地 `language_server` 发现与 Connect RPC 探测（只读核验登录邮箱、原生模型菜单与生成状态）。
//!
//! 发现机制与 Connect RPC 协议字段参考自 Antigravity Context Viewer (Prism v0.9.5, MIT License)：
//! - 读取 `<home>/.gemini/antigravity/daemon/hub_*.json`（跳过符号链接、超大文件、已退出 PID）；
//! - 仅访问本机回环 `http://127.0.0.1:<httpPort>/exa.language_server_pb.LanguageServerService/<Method>`，
//!   附带 `Connect-Protocol-Version: 1` 与 `x-codeium-csrf-token`。

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{Context, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

use super::store::{is_valid_email, normalize_email};

const MAX_HUB_JSON_BYTES: u64 = 64 * 1024;
const RPC_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HubFile {
    #[serde(default)]
    pid: u32,
    #[serde(default)]
    http_port: u16,
    #[serde(default)]
    csrf_token: String,
    #[serde(default)]
    ls_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredHub {
    pub pid: u32,
    pub http_port: u16,
    pub csrf_token: String,
    pub ls_version: String,
}

/// 从活跃 AGY 实例读出的实时权威状态。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveHostSnapshot {
    pub hub_pid: u32,
    pub http_port: u16,
    pub not_consumer: bool,
    pub email: Option<String>,
    pub models: Vec<String>,
    pub busy: bool,
}

/// 抽象本地 AGY 宿主探测接口，便于状态机集成测试注入 `wiremock` 或虚拟宿主。
#[async_trait::async_trait]
pub trait LiveHostProbe: Send + Sync {
    async fn probe(&self) -> anyhow::Result<Option<LiveHostSnapshot>>;
}

pub struct DaemonLiveHostProbe {
    daemon_dir: PathBuf,
    http: reqwest::Client,
}

impl DaemonLiveHostProbe {
    pub fn for_home(home: &Path) -> anyhow::Result<Self> {
        // 本机回环 RPC 强制直连（绝不走系统代理）。
        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(2))
            .timeout(RPC_TIMEOUT)
            .build()
            .context("初始化本地 AGY 探测客户端失败")?;
        Ok(Self {
            daemon_dir: home.join(".gemini").join("antigravity").join("daemon"),
            http,
        })
    }
}

#[async_trait::async_trait]
impl LiveHostProbe for DaemonLiveHostProbe {
    async fn probe(&self) -> anyhow::Result<Option<LiveHostSnapshot>> {
        let hubs = discover_live_hubs(&self.daemon_dir, is_pid_alive);
        let mut verified = hubs.into_iter().filter(|hub| {
            super::super::desktop::owns_language_server(hub.pid, hub.http_port)
        });
        let Some(hub) = verified.next() else { return Ok(None) };
        ensure!(verified.next().is_none(), "有多个 AGY 本地服务，无法确定当前账号");
        let snapshot = probe_hub(&self.http, &hub).await?;
        ensure!(super::super::desktop::owns_language_server(hub.pid, hub.http_port),
                "AGY 本地服务已重启，请重新检测");
        Ok(Some(snapshot))
    }
}

fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        crate::windows_integration::is_process_alive(pid)
    }
    #[cfg(unix)]
    {
        // SAFETY: `kill(pid, 0)` only checks process existence without sending a signal.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }
}

/// 扫描 `<home>/.gemini/antigravity/daemon/hub_*.json`，按修改时间从新到旧返回存活实例。
pub fn discover_live_hubs(
    daemon_dir: &Path,
    pid_alive: impl Fn(u32) -> bool,
) -> Vec<DiscoveredHub> {
    let Ok(meta) = fs::symlink_metadata(daemon_dir) else {
        return Vec::new();
    };
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(daemon_dir) else {
        return Vec::new();
    };
    let mut found: Vec<(SystemTime, DiscoveredHub)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("hub_") || !name.ends_with(".json") {
            continue;
        }
        let path = entry.path();
        let Ok(file_meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !file_meta.is_file()
            || file_meta.file_type().is_symlink()
            || file_meta.len() > MAX_HUB_JSON_BYTES
        {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(hub) = serde_json::from_str::<HubFile>(&raw) else {
            continue;
        };
        if hub.http_port == 0 || hub.csrf_token.trim().is_empty() || !pid_alive(hub.pid) {
            continue;
        }
        let mtime = file_meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        found.push((
            mtime,
            DiscoveredHub {
                pid: hub.pid,
                http_port: hub.http_port,
                csrf_token: hub.csrf_token,
                ls_version: hub.ls_version,
            },
        ));
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.pid.cmp(&a.1.pid)));
    found.into_iter().map(|(_, hub)| hub).collect()
}

pub async fn probe_hub(
    http: &reqwest::Client,
    hub: &DiscoveredHub,
) -> anyhow::Result<LiveHostSnapshot> {
    let base = format!("http://127.0.0.1:{}", hub.http_port);
    probe_base_url(http, &base, hub.pid, hub.http_port, &hub.csrf_token).await
}

pub async fn probe_base_url(
    http: &reqwest::Client,
    base_url: &str,
    hub_pid: u32,
    http_port: u16,
    csrf_token: &str,
) -> anyhow::Result<LiveHostSnapshot> {
    let user_resp = rpc_post(http, base_url, "GetUserStatus", csrf_token).await?;
    let auth_resp = rpc_post(http, base_url, "GetAuthStatus", csrf_token).await?;
    let not_consumer = not_personal(&auth_resp);
    let email = extract_user_email(&user_resp);
    let models = extract_native_models(&user_resp);
    let busy = match rpc_post(http, base_url, "GetAllCascadeTrajectories", csrf_token).await {
        Ok(value) => has_active_trajectory(&value),
        Err(_) => true,
    };

    Ok(LiveHostSnapshot {
        hub_pid,
        http_port,
        not_consumer,
        email,
        models,
        busy,
    })
}

async fn rpc_post(
    http: &reqwest::Client,
    base_url: &str,
    method: &str,
    csrf_token: &str,
) -> anyhow::Result<Value> {
    let url = format!(
        "{}/exa.language_server_pb.LanguageServerService/{method}",
        base_url.trim_end_matches('/')
    );
    let response = http
        .post(&url)
        .header("content-type", "application/json")
        .header("connect-protocol-version", "1")
        .header("x-codeium-csrf-token", csrf_token)
        .json(&json!({}))
        .send()
        .await
        .with_context(|| format!("调用 AGY 本地接口 {method} 失败"))?;
    let status = response.status();
    ensure!(status.is_success(), "AGY 本地接口 {method} 返回 HTTP {status}");
    let body = response
        .bytes()
        .await
        .context("读取 AGY 本地接口响应失败")?;
    if body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&body).with_context(|| format!("解析 AGY 本地接口 {method} 响应失败"))
}

fn not_personal(auth_status: &Value) -> bool {
    let mode = auth_status
        .pointer("/authResult/authMode")
        .or_else(|| auth_status.get("authMode"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    !matches!(mode.to_ascii_lowercase().as_str(),
        "auth_mode_personal_consumer" | "auth_mode_consumer" | "consumer")
}

pub fn extract_user_email(user_status_resp: &Value) -> Option<String> {
    let raw = user_status_resp
        .pointer("/userStatus/email")
        .or_else(|| user_status_resp.get("email"))
        .and_then(Value::as_str)?;
    let normalized = normalize_email(raw);
    is_valid_email(&normalized).then_some(normalized)
}

pub fn has_active_trajectory(trajectories_resp: &Value) -> bool {
    let Some(map) = trajectories_resp
        .get("trajectorySummaries")
        .and_then(Value::as_object)
    else {
        return true;
    };
    map.values().any(|summary| {
        let status = summary
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_uppercase();
        !matches!(status.rsplit('_').next(), Some("IDLE" | "DONE" | "FINISHED" | "COMPLETED" |
            "CANCELED" | "CANCELLED" | "ERROR" | "FAILED" | "STOPPED" | "TERMINATED"))
    })
}

/// 从 `GetUserStatus` 提取真实原生模型菜单（与此前验证通过的 `companion.cjs` 过滤与去重规则一致）。
pub fn extract_native_models(user_status_resp: &Value) -> Vec<String> {
    let Some(configs) = user_status_resp
        .pointer("/userStatus/cascadeModelConfigData/clientModelConfigs")
        .or_else(|| user_status_resp.pointer("/cascadeModelConfigData/clientModelConfigs"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut ordered = Vec::new();
    for cfg in configs {
        let Some(obj) = cfg.as_object() else { continue };
        let flag_true = |k: &str| obj.get(k).and_then(Value::as_bool) == Some(true);
        if flag_true("disabled")
            || flag_true("unavailable")
            || flag_true("isUnavailable")
            || flag_true("isHistorical")
            || flag_true("deprecated")
            || obj.get("enabled").and_then(Value::as_bool) == Some(false)
            || obj.get("status").and_then(Value::as_str) == Some("unavailable")
        {
            continue;
        }
        let Some(raw_text) = ["label", "modelDisplayName", "displayName", "modelId"]
            .into_iter()
            .find_map(|key| {
                obj.get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
        else {
            continue;
        };
        let lower = raw_text.to_ascii_lowercase();
        if raw_text.contains('@')
            || raw_text.chars().any(char::is_control)
            || lower.starts_with("chat_")
            || lower.starts_with("tab_")
            || lower.starts_with("model_placeholder_")
        {
            continue;
        }
        let mut text = raw_text.to_string();
        let effort_raw = obj
            .get("effort")
            .or_else(|| obj.get("thinkingLevel"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let effort = effort_raw
            .strip_prefix("thinking_level_")
            .unwrap_or(&effort_raw);
        if matches!(
            effort,
            "low" | "medium" | "high" | "xhigh" | "extra" | "ultra" | "max" | "minimal"
        ) && !text.to_ascii_lowercase().contains(effort)
        {
            text.push_str(&format!(" ({effort})"));
        }
        if text.len() <= 160 && seen.insert(text.clone()) {
            ordered.push(text);
            if ordered.len() >= 128 {
                break;
            }
        }
    }
    ordered
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn extract_native_models_filters_placeholders_disabled_and_appends_effort() {
        let resp = json!({
            "userStatus": {
                "email": "Alice@Example.Invalid",
                "cascadeModelConfigData": {
                    "clientModelConfigs": [
                        { "label": "Gemini 4 Neon", "thinkingLevel": "THINKING_LEVEL_HIGH" },
                        { "label": "Gemini 4 Neon", "thinkingLevel": "THINKING_LEVEL_HIGH" },
                        { "label": "Gemini 4 Carbon (Low)", "effort": "low" },
                        { "label": "MODEL_PLACEHOLDER_M1", "disabled": false },
                        { "label": "chat_internal" },
                        { "label": "Hidden Disabled", "disabled": true },
                        { "label": "Bad email@leak.invalid" }
                    ]
                }
            }
        });
        assert_eq!(
            extract_user_email(&resp).as_deref(),
            Some("alice@example.invalid")
        );
        assert_eq!(
            extract_native_models(&resp),
            vec!["Gemini 4 Neon (high)", "Gemini 4 Carbon (Low)"]
        );
    }

    #[test]
    fn trajectory_status_detects_running_and_idle() {
        assert!(not_personal(&json!({})));
        assert!(not_personal(&json!({"authMode":"AUTH_MODE_ENTERPRISE_GATEWAY"})));
        assert!(has_active_trajectory(&json!({})));
        let idle = json!({
            "trajectorySummaries": {
                "t1": { "status": "CASCADE_RUN_STATUS_IDLE" }
            }
        });
        assert!(!has_active_trajectory(&idle));

        let running = json!({
            "trajectorySummaries": {
                "t1": { "status": "CASCADE_RUN_STATUS_IDLE" },
                "t2": { "status": "CASCADE_RUN_STATUS_RUNNING" }
            }
        });
        assert!(has_active_trajectory(&running));
    }

    #[test]
    fn discover_live_hubs_skips_dead_pids_and_sorts_newest_first() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("daemon");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("hub_1001.json"),
            r#"{"pid":1001,"httpPort":41001,"csrfToken":"tok-dead","lsVersion":"2.40.0"}"#,
        )
        .unwrap();
        fs::write(
            dir.join("hub_2002.json"),
            r#"{"pid":2002,"httpPort":42002,"csrfToken":"tok-live","lsVersion":"2.40.0"}"#,
        )
        .unwrap();
        fs::write(dir.join("other.json"), r#"{"pid":2002,"httpPort":43003,"csrfToken":"x"}"#)
            .unwrap();

        let hubs = discover_live_hubs(&dir, |pid| pid == 2002);
        assert_eq!(hubs.len(), 1);
        assert_eq!(hubs[0].pid, 2002);
        assert_eq!(hubs[0].http_port, 42002);
        assert_eq!(hubs[0].csrf_token, "tok-live");
    }

    #[tokio::test]
    async fn probe_base_url_parses_user_auth_and_busy_state() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/exa.language_server_pb.LanguageServerService/GetUserStatus"))
            .and(header("x-codeium-csrf-token", "csrf-123"))
            .and(header("connect-protocol-version", "1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "userStatus": {
                    "email": "bob@example.invalid",
                    "cascadeModelConfigData": {
                        "clientModelConfigs": [
                            { "label": "Gemini 4 Neon" }
                        ]
                    }
                }
            })))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/exa.language_server_pb.LanguageServerService/GetAuthStatus"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "authResult": { "authMode": "AUTH_MODE_PERSONAL_CONSUMER" }
            })))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "trajectorySummaries": {
                    "c1": { "status": "CASCADE_RUN_STATUS_RUNNING" }
                }
            })))
            .mount(&server)
            .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let snap = probe_base_url(&http, &server.uri(), 4242, server.address().port(), "csrf-123")
            .await
            .unwrap();
        assert_eq!(snap.email.as_deref(), Some("bob@example.invalid"));
        assert_eq!(snap.models, vec!["Gemini 4 Neon"]);
        assert!(!snap.not_consumer);
        assert!(snap.busy);
    }
}
