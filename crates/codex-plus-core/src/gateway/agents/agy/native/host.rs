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

use super::super::desktop::{RunningDesktop, owns_language_server};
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
    pub(super) personal_email: Result<String, LoginIssue>,
    pub models: Vec<String>,
    pub(super) activity: Activity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Activity {
    Idle,
    Running,
    Unknown,
    Unavailable,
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

    fn verified_hub(&self, desktop: &RunningDesktop) -> anyhow::Result<Option<DiscoveredHub>> {
        let hubs = discover_live_hubs(&self.daemon_dir, is_pid_alive);
        select_hub(hubs, |hub| owns_language_server(desktop, hub.pid, hub.http_port))
    }

    // 直连模式也能检查任务，无须读取官方账号、模型或对话内容。
    pub(super) async fn idle_hub(&self, desktop: &RunningDesktop) -> anyhow::Result<(u32, u16)> {
        // 仅重查未出现的 hub。服务歧义、RPC 失败及非空闲状态均立即停止。
        let mut found = self.verified_hub(desktop)?;
        for _ in 0..6 {
            if found.is_some() { break; }
            tokio::time::sleep(Duration::from_millis(350)).await;
            found = self.verified_hub(desktop)?;
        }
        let hub = found.context("AGY 服务尚未就绪，请稍后重试或从托盘正常退出")?;
        let base = format!("http://127.0.0.1:{}", hub.http_port);
        let response = rpc_post(&self.http, &base, "GetAllCascadeTrajectories", &hub.csrf_token)
            .await.map_err(|_| anyhow::anyhow!("暂时无法读取 AGY 任务状态，请稍后重试或从托盘正常退出"))?;
        ensure!(owns_language_server(desktop, hub.pid, hub.http_port),
                "AGY 本地服务已重启，请重新检测");
        check_restart_activity(&response)?;
        Ok((hub.pid, hub.http_port))
    }

    pub(super) async fn probe(&self, desktop: &RunningDesktop) -> anyhow::Result<Option<LiveHostSnapshot>> {
        let Some(hub) = self.verified_hub(desktop)? else { return Ok(None) };
        let snapshot = probe_hub(&self.http, &hub).await?;
        ensure!(owns_language_server(desktop, hub.pid, hub.http_port),
                "AGY 本地服务已重启，请重新检测");
        Ok(Some(snapshot))
    }

    // 只等待这一轮启动对应的宿主。中转不要求个人邮箱，官方模式需等待完整的个人身份。
    pub(super) async fn ready(&self, desktop: &RunningDesktop, native: bool) -> anyhow::Result<bool> {
        let Some(hub) = self.verified_hub(desktop)? else { return Ok(false) };
        let base = format!("http://127.0.0.1:{}", hub.http_port);
        let ready = login_ready(&self.http, &base, &hub.csrf_token, native).await?;
        Ok(ready && owns_language_server(desktop, hub.pid, hub.http_port))
    }
}

async fn login_ready(http: &reqwest::Client, base: &str, csrf: &str, native: bool) -> anyhow::Result<bool> {
    let auth = rpc_post(http, base, "GetAuthStatus", csrf).await?;
    if !native {
        return Ok(auth.get("authResult").unwrap_or(&auth).get("hasValidAuth") == Some(&Value::Bool(true)));
    }
    let user = rpc_post(http, base, "GetUserStatus", csrf).await?;
    Ok(personal_email(&auth, &user).is_ok())
}

fn select_hub(
    hubs: Vec<DiscoveredHub>, mut belongs_to_desktop: impl FnMut(&DiscoveredHub) -> bool,
) -> anyhow::Result<Option<DiscoveredHub>> {
    let mut verified = hubs.into_iter().filter(|hub| belongs_to_desktop(hub));
    let Some(hub) = verified.next() else { return Ok(None) };
    ensure!(verified.next().is_none(), "有多个 AGY 本地服务，无法确定当前账号");
    Ok(Some(hub))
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
    let Ok(meta) = fs::metadata(daemon_dir) else {
        return Vec::new();
    };
    if !meta.is_dir() || fs::canonicalize(daemon_dir).is_err() {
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
    let personal_email = personal_email(&auth_resp, &user_resp);
    let models = extract_native_models(&user_resp);
    let activity = match rpc_post(http, base_url, "GetAllCascadeTrajectories", csrf_token).await {
        Ok(value) => trajectory_activity(&value),
        Err(_) => Activity::Unavailable,
    };

    Ok(LiveHostSnapshot {
        hub_pid,
        http_port,
        personal_email,
        models,
        activity,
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
    // 空响应体不是合法的 ProtoJSON，不能和成功返回的空对象混为一谈。
    ensure!(!body.is_empty(), "AGY 本地接口 {method} 返回空响应");
    serde_json::from_slice(&body).with_context(|| format!("解析 AGY 本地接口 {method} 响应失败"))
}

/// 只把确认过的个人邮箱传给切号流程。失败时只保留原因，不把宿主原始响应交给界面。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LoginIssue {
    InvalidAuth,
    MissingEmail,
    Unsupported,
    UnconfirmedTier,
    Conflict,
}

impl LoginIssue {
    pub(super) fn state(self) -> &'static str {
        match self {
            Self::InvalidAuth => "invalidAuth",
            Self::MissingEmail => "missingEmail",
            Self::Unsupported => "unsupported",
            Self::UnconfirmedTier => "unconfirmedTier",
            Self::Conflict => "identityConflict",
        }
    }
}

impl LiveHostSnapshot {
    pub(super) fn email(&self) -> Option<&str> {
        self.personal_email.as_deref().ok()
    }

    pub(super) fn has_identity_conflict(&self) -> bool {
        matches!(self.personal_email, Err(LoginIssue::Conflict | LoginIssue::Unsupported))
    }
}

fn has_managed_identity(v: &Value) -> bool {
    ["organizationId", "organization", "organizationName", "orgId", "teamId", "teamName", "organizationIds", "organizationDomain",
     "enterpriseId", "workspaceId", "managedDomain", "isEnterprise", "isManaged",
     "isOrganization", "isTeam", "isWorkspace", "isEnterpriseUser", "isManagedUser",
     "isTeamMember", "isOrgUser", "isEnterpriseManaged", "isApiKey", "apiKey", "gatewayUrl", "isGateway"].iter().any(|key| {
        v.get(*key).is_some_and(|field| !field.is_null() && field.as_bool() != Some(false)
            && !field.as_array().is_some_and(Vec::is_empty)
            && field.as_str().is_none_or(|s| !s.trim().is_empty()))
    })
}

// 2.40 的个人 Pro/Ultra 也可能返回 TEAMS_TIER_PRO 与 planName="Pro"。它们只能用于排除矛盾，不能证明身份。
fn confirmed_personal_tier(user: &Value) -> Result<(), LoginIssue> {
    let tier = &user["userTier"];
    let (expected, allowed_plan_names, allowed_teams_tiers): (&str, &[&str], &[&str]) = match tier.get("id").and_then(Value::as_str) {
        Some("g1-pro-tier") => ("Google AI Pro", &["Pro", "Google AI Pro"], &["TEAMS_TIER_PRO"]),
        Some("g1-ultra-tier") => ("Google AI Ultra", &["Pro", "Ultra", "Google AI Ultra"], &["TEAMS_TIER_PRO", "TEAMS_TIER_ULTRA"]),
        _ => return Err(LoginIssue::UnconfirmedTier),
    };
    if tier.get("name").is_some_and(|name| name != expected) {
        return Err(LoginIssue::Conflict);
    }
    let plan = &user["planStatus"];
    let info = &plan["planInfo"];
    if user.get("planStatus").is_some_and(|p| !p.is_object())
        || plan.get("planInfo").is_some_and(|p| !p.is_object())
        || info.get("planName").and_then(Value::as_str).is_some_and(|name| !allowed_plan_names.contains(&name))
        || info.get("teamsTier").and_then(Value::as_str).is_some_and(|t| !allowed_teams_tiers.contains(&t))
    {
        return Err(LoginIssue::Conflict);
    }
    Ok(())
}

pub(super) fn personal_email(auth: &Value, status: &Value) -> Result<String, LoginIssue> {
    use LoginIssue::*;
    let result = auth.get("authResult").unwrap_or(auth);
    let user = status.get("userStatus").unwrap_or(status);
    if !result.is_object() || !user.is_object() {
        return Err(InvalidAuth);
    }
    let plan = &user["planStatus"];
    let info = &plan["planInfo"];
    let sources = [auth, result, status, user, plan, info, &user["userTier"]];
    if sources.iter().any(|v| has_managed_identity(v)) {
        return Err(Conflict);
    }
    for field in ["teamsTier", "planName", "name", "id"] {
        let obj = if matches!(field, "name" | "id") { &user["userTier"] } else { info };
        if let Some(text) = obj.get(field).and_then(Value::as_str) {
            let text = text.to_ascii_lowercase();
            if ["enterprise", "workspace", "organization", "business", "gateway", "api_key", "api-key"]
                .iter().any(|word| text.contains(*word)) || text == "teams_tier_teams" || text == "team" {
                return Err(Conflict);
            }
        }
    }
    let mut unified = None;
    for source in [auth, result, status, user] {
        if let Some(flag) = source.get("unified") {
            let flag = flag.as_bool().ok_or(Conflict)?;
            if unified.is_some_and(|previous| previous != flag) {
                return Err(Conflict);
            }
            unified = Some(flag);
        }
    }
    let explicit = auth.get("authMode").is_some() || result.get("authMode").is_some();
    for v in sources {
        if v.get("hasValidAuth").is_some_and(|flag| flag.as_bool() != Some(true)) {
            return Err(InvalidAuth);
        }
        if let Some(mode) = v.get("authMode") {
            let mode = mode.as_str().ok_or(Unsupported)?.to_ascii_lowercase();
            if !matches!(mode.as_str(), "auth_mode_personal_consumer" | "auth_mode_consumer" | "consumer") {
                return Err(Unsupported);
            }
        }
    }
    let email = extract_user_email(status).ok_or(MissingEmail)?;
    let (local, domain) = email.split_once('@').ok_or(MissingEmail)?;
    if local.chars().any(|c| !c.is_alphanumeric() && !".!#$%&'*+-/=?^_\x60{|}~".contains(c))
        || local.starts_with('.') || local.ends_with('.') || local.contains("..")
        || !domain.contains('.') || domain.split('.').any(|part|
            part.is_empty() || part.starts_with('-') || part.ends_with('-'))
    {
        return Err(MissingEmail);
    }
    for source in [auth, result, status] {
        if source.get("email").is_some_and(|v| v.as_str().map(normalize_email).as_ref() != Some(&email)) {
            return Err(Conflict);
        }
    }
    if !explicit {
        // AGY 2.40.1 的 Classic 与 Unified 都可能省略 authMode。
        // 两个 RPC 必须分别给出有效登录和可确认的个人套餐。
        if auth.pointer("/authResult/hasValidAuth") != Some(&Value::Bool(true))
            || status.pointer("/userStatus/email").is_none()
        {
            return Err(InvalidAuth);
        }
        confirmed_personal_tier(user)?;
    }
    Ok(email)
}

pub fn extract_user_email(user_status_resp: &Value) -> Option<String> {
    let raw = user_status_resp
        .pointer("/userStatus/email")
        .or_else(|| user_status_resp.get("email"))
        .and_then(Value::as_str)?;
    let normalized = normalize_email(raw);
    is_valid_email(&normalized).then_some(normalized)
}

fn check_restart_activity(response: &Value) -> anyhow::Result<()> {
    match trajectory_activity(response) {
        Activity::Idle => Ok(()),
        Activity::Running => anyhow::bail!("AGY 仍有任务在运行，请等待完成或先在 AGY 中停止任务，再重启"),
        Activity::Unknown | Activity::Unavailable => anyhow::bail!("无法确认 AGY 任务状态，请重新检测或从托盘正常退出"),
    }
}

fn trajectory_activity(trajectories_resp: &Value) -> Activity {
    // AGY 2.40.1 在没有任务时按 ProtoJSON 规则省略空 map，实测返回 HTTP 200 + {}。
    // 仅接受这个完整空对象。错误对象、字段类型变化和无法识别的任务状态继续阻止重启。
    if trajectories_resp.as_object().is_some_and(|obj| obj.is_empty()) {
        return Activity::Idle;
    }
    let Some(map) = trajectories_resp
        .get("trajectorySummaries")
        .and_then(Value::as_object)
    else {
        return Activity::Unknown;
    };
    let mut activity = Activity::Idle;
    for summary in map.values() {
        let status = summary
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_uppercase();
        match status.rsplit('_').next() {
            Some("IDLE" | "DONE" | "FINISHED" | "COMPLETED" | "CANCELED" | "CANCELLED" |
                "ERROR" | "FAILED" | "STOPPED" | "TERMINATED") => {}
            Some("RUNNING" | "GENERATING" | "QUEUED" | "PENDING") => return Activity::Running,
            _ => activity = Activity::Unknown,
        }
    }
    activity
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

    fn unified_pro() -> (Value, Value) {
        (
            json!({"authResult":{"hasValidAuth": true, "unified": true, "grantedScopes": []}}),
            json!({"userStatus":{
                "email":"alice@example.invalid",
                "userTier":{"id":"g1-pro-tier", "name":"Google AI Pro"},
                "planStatus":{"planInfo":{"teamsTier":"TEAMS_TIER_PRO", "planName":"Pro"}},
                "cascadeModelConfigData":{"clientModelConfigs":[{"label":"Gemini 4 Neon"}]}
            }}),
        )
    }

    #[test]
    fn agy_native_240_pro_and_explicit_classic_are_personal() {
        let (auth, user) = unified_pro();
        assert_eq!(personal_email(&auth, &user).as_deref(), Ok("alice@example.invalid"));
        let mut ultra = user.clone();
        ultra["userStatus"]["userTier"] = json!({"id":"g1-ultra-tier","name":"Google AI Ultra"});
        assert!(personal_email(&auth, &ultra).is_ok());
        for mode in ["AUTH_MODE_PERSONAL_CONSUMER", "auth_mode_consumer", "consumer"] {
            let classic = json!({"authResult":{"authMode":mode,"unified":false,"hasValidAuth":true}});
            let minimal = json!({"userStatus":{"email":"ALICE@example.invalid"}});
            assert_eq!(personal_email(&classic, &minimal).as_deref(), Ok("alice@example.invalid"));
            assert!(personal_email(&json!({"authMode":mode}), &minimal).is_ok());
        }
        let classic = json!({"authResult":{"hasValidAuth":true,"grantedScopes":[]}});
        let minimal = json!({"userStatus":{"email":"alice@example.invalid"}});
        assert_eq!(personal_email(&classic, &user).as_deref(), Ok("alice@example.invalid"));
        assert_eq!(personal_email(&classic, &minimal), Err(LoginIssue::UnconfirmedTier));
        let mut classic = classic;
        classic["authResult"]["unified"] = json!(false);
        assert_eq!(personal_email(&classic, &user).as_deref(), Ok("alice@example.invalid"));
        let mut conflict = user.clone();
        conflict["userStatus"]["unified"] = json!(true);
        assert_eq!(personal_email(&classic, &conflict), Err(LoginIssue::Conflict));
    }

    #[test]
    fn agy_explicit_nonpersonal_modes_and_invalid_auth_never_fall_back() {
        let (auth, user) = unified_pro();
        for mode in ["AUTH_MODE_ENTERPRISE", "AUTH_MODE_ENTERPRISE_GATEWAY", "AUTH_MODE_API_KEY",
                     "gateway", "unknown", ""] {
            let mut bad = auth.clone();
            bad["authResult"]["authMode"] = json!(mode);
            assert!(personal_email(&bad, &user).is_err());
            bad["authResult"]["authMode"] = json!("consumer");
            bad["authMode"] = json!(mode);
            assert!(personal_email(&bad, &user).is_err());
        }
        for bad in [
            json!({"authResult":{"authMode":null,"unified":true,"hasValidAuth":true}}),
            json!({"authResult":{"authMode":"consumer","hasValidAuth":false}}),
            json!({"authResult":{"hasValidAuth":false,"unified":true}}),
            json!({"authResult":{"hasValidAuth":"true","unified":true}}),
            json!({"authResult":{"hasValidAuth":true,"unified":null}}),
            json!({"authResult":{"unified":true}}),
            json!({"authResult":{"unified":true,"hasValidAuth":true},"unified":false}),
            json!({}),
        ] {
            assert!(personal_email(&bad, &user).is_err());
        }
    }

    #[test]
    fn agy_unified_requires_identity_and_consistent_personal_tier() {
        let (auth, user) = unified_pro();
        for email in [json!(""), json!(null), json!("invalid"), json!("x@.."), json!("<x>@example.invalid"), json!("a@b@c.net")] {
            let mut bad = user.clone();
            bad["userStatus"]["email"] = email;
            assert_eq!(personal_email(&auth, &bad), Err(LoginIssue::MissingEmail));
        }
        for (pointer, value) in [
            ("/userStatus/userTier/id", json!("unknown")),
            ("/userStatus/userTier/name", json!("Google AI Ultra")),
            ("/userStatus/planStatus/planInfo/teamsTier", json!("TEAMS_TIER_ENTERPRISE")),
            ("/userStatus/planStatus/planInfo/planName", json!("Business")),
            ("/userStatus/planStatus", json!({"organizationId":"fixture"})),
            ("/userStatus/userTier", json!({"name":"Google AI Pro"})),
            ("/userStatus/userTier", json!(null)),
        ] {
            let mut bad = user.clone();
            *bad.pointer_mut(pointer).unwrap() = value;
            assert!(personal_email(&auth, &bad).is_err(), "{pointer}");
        }
        for key in ["organizationId", "teamId", "isManaged", "isEnterprise", "isWorkspace"] {
            let mut bad = user.clone();
            bad["userStatus"][key] = json!(true);
            assert_eq!(personal_email(&auth, &bad), Err(LoginIssue::Conflict));
        }
        let mut mismatch = auth.clone();
        mismatch["authResult"]["email"] = json!("other@example.invalid");
        assert_eq!(personal_email(&mismatch, &user), Err(LoginIssue::Conflict));
        let mut missing = user.clone();
        missing["userStatus"].as_object_mut().unwrap().remove("email");
        assert_eq!(personal_email(&auth, &missing), Err(LoginIssue::MissingEmail));
        let email_only = json!({"userStatus":{"email":"alice@example.invalid"}});
        assert_eq!(personal_email(&auth, &email_only), Err(LoginIssue::UnconfirmedTier));
    }

    #[tokio::test]
    async fn agy_unified_240_loopback_reads_both_statuses_without_auth_mode() {
        let (auth, user) = unified_pro();
        let server = MockServer::start().await;
        for (rpc, response) in [("GetAuthStatus", auth), ("GetUserStatus", user),
            ("GetAllCascadeTrajectories", json!({}))] {
            Mock::given(method("POST"))
                .and(path(format!("/exa.language_server_pb.LanguageServerService/{rpc}")))
                .respond_with(ResponseTemplate::new(200).set_body_json(response))
                .expect(1).mount(&server).await;
        }
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let snap = probe_base_url(&http, &server.uri(), 42, server.address().port(), "fixture").await.unwrap();
        assert_eq!(snap.email(), Some("alice@example.invalid"));
        assert_eq!(snap.activity, Activity::Idle);
        assert_eq!(snap.models, ["Gemini 4 Neon"]);
    }

    #[test]
    fn agy_native_selects_only_the_current_desktops_hub_even_if_an_older_service_lives() {
        let hubs = || [10, 11].into_iter().map(|pid| DiscoveredHub {
            pid, http_port: 41800 + pid as u16, csrf_token: "fixture".into(), ls_version: "2.43.1".into(),
        }).collect();
        assert_eq!(select_hub(hubs(), |h| h.pid == 11).unwrap().unwrap().pid, 11);
        assert!(select_hub(hubs(), |_| false).unwrap().is_none());
        assert!(select_hub(hubs(), |_| true).is_err());
    }

    #[tokio::test]
    async fn agy_native_startup_requires_personal_identity_only_after_restoring_official_mode() {
        let server = MockServer::start().await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (auth, user) = unified_pro();
        for (rpc, response, count) in [
            ("GetAuthStatus", json!({"authResult":{"hasValidAuth":true,"authMode":"AUTH_MODE_ENTERPRISE_GATEWAY"}}), 2),
            ("GetUserStatus", json!({"userStatus":{}}), 1),
        ] {
            Mock::given(method("POST"))
                .and(path(format!("/exa.language_server_pb.LanguageServerService/{rpc}")))
                .respond_with(ResponseTemplate::new(200).set_body_json(response))
                .expect(count as u64).mount(&server).await;
        }
        assert!(login_ready(&http, &server.uri(), "fixture", false).await.unwrap());
        assert!(!login_ready(&http, &server.uri(), "fixture", true).await.unwrap());
        server.verify().await;
        server.reset().await;
        for (rpc, response) in [("GetAuthStatus", auth), ("GetUserStatus", user)] {
            Mock::given(method("POST"))
                .and(path(format!("/exa.language_server_pb.LanguageServerService/{rpc}")))
                .respond_with(ResponseTemplate::new(200).set_body_json(response))
                .expect(1).mount(&server).await;
        }
        assert!(login_ready(&http, &server.uri(), "fixture", true).await.unwrap());
    }

    #[test]
    fn restart_is_independent_of_login_and_preserves_live_runs() {
        assert!(check_restart_activity(&json!({})).is_ok());
        assert!(check_restart_activity(&json!({"trajectorySummaries": {
            "idle": {"status": "CASCADE_RUN_STATUS_IDLE"}
        }})).is_ok());
        for status in ["RUNNING", "GENERATING", "QUEUED", "PENDING", "UNRECOGNIZED"] {
            let status = format!("CASCADE_RUN_STATUS_{status}");
            assert!(check_restart_activity(&json!({"trajectorySummaries": {
                "idle": {"status": "CASCADE_RUN_STATUS_IDLE"},
                "other": {"status": status, "hasActivity":true, "notFullyIdle":true,
                    "latestExecutorTerminationReason":"EXECUTOR_TERMINATION_REASON_ERROR"}
            }})).is_err());
        }
        assert!(check_restart_activity(&json!({"error":"offline"})).is_err());
    }

    #[test]
    fn trajectory_status_detects_running_and_idle() {
        assert_eq!(trajectory_activity(&json!({})), Activity::Idle);
        for invalid in [json!(null), json!([]), json!({"error":"unavailable"}),
            json!({"trajectorySummaries":null}), json!({"trajectorySummaries":[]})] {
            assert_eq!(trajectory_activity(&invalid), Activity::Unknown);
        }
        assert_eq!(trajectory_activity(&json!({"trajectorySummaries":{"t1":{}}})), Activity::Unknown);
        assert_eq!(trajectory_activity(&json!({"trajectorySummaries":{}})), Activity::Idle);
        let idle = json!({
            "trajectorySummaries": {
                "t1": { "status": "CASCADE_RUN_STATUS_IDLE" }
            }
        });
        assert_eq!(trajectory_activity(&idle), Activity::Idle);

        let running = json!({
            "trajectorySummaries": {
                "t1": { "status": "CASCADE_RUN_STATUS_IDLE" },
                "t2": { "status": "CASCADE_RUN_STATUS_RUNNING" }
            }
        });
        assert_eq!(trajectory_activity(&running), Activity::Running);
    }

    #[tokio::test]
    async fn empty_body_and_http_error_cannot_authorize_restart() {
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        for code in [200, 503] {
            let server = MockServer::start().await;
            Mock::given(method("POST")).respond_with(ResponseTemplate::new(code))
                .mount(&server).await;
            assert!(rpc_post(&http, &server.uri(), "GetAllCascadeTrajectories", "fixture").await.is_err());
        }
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
        assert_eq!(snap.email(), Some("bob@example.invalid"));
        assert_eq!(snap.models, vec!["Gemini 4 Neon"]);
        assert!(snap.personal_email.is_ok());
        assert_eq!(snap.activity, Activity::Running);
    }
}
