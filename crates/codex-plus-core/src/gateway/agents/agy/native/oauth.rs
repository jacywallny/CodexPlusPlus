//! AGY 原生官方账号 OAuth 登录与 token 刷新（独立于网关 `sub:antigravity` 流程）。
//!
//! 复用官方 Antigravity 桌面 OAuth 客户端与 6 项原生 scope（含 `aicode`），
//! 使用 PKCE S256 + `prompt=select_account consent` + `access_type=offline` + 本机回环回调。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, bail, ensure};
use serde_json::Value;
use tokio::sync::oneshot;

use crate::gateway::subscriptions::{RESPONSE_BODY_LIMIT, google, oauth, read_response_text};

use super::cred::{NativeCredential, Slot};

/// 独立浏览器授权和刷新必须使用相同客户端。绝不从 AGY 程序、网关或其他账号提取客户端密钥。
struct App {
    slot: Slot,
    id: String,
    secret: String,
}

impl App {
    fn classic() -> Self {
        Self {
            slot: Slot::Classic,
            id: google::ANTIGRAVITY.client_id.into(),
            secret: google::ANTIGRAVITY.client_secret.into(),
        }
    }

    fn unified(id: &str, secret: &str) -> anyhow::Result<Self> {
        // 与 Prism 已确认的 Unified OAuth 客户端 ID 摘要一致，不能把 Classic 令牌改名使用。
        let known = "69dee430c4e956f6b672b99a846566d6a86814999fc3b3b050697c0d65ea80c3";
        ensure!(crate::gateway::subscriptions::b_shared::sha256_hex(id.trim().as_bytes()) == known
            && !secret.trim().is_empty(), "Unified 客户端配置不完整或不匹配，未开始授权");
        Ok(Self { slot: Slot::Unified, id: id.trim().into(), secret: secret.trim().into() })
    }

    fn for_slot(slot: Slot) -> anyhow::Result<Self> {
        if slot == Slot::Classic { return Ok(Self::classic()); }
        Self::unified(
            &std::env::var("CODEX_PLUS_AGY_UNIFIED_CLIENT_ID").unwrap_or_default(),
            &std::env::var("CODEX_PLUS_AGY_UNIFIED_CLIENT_SECRET").unwrap_or_default(),
        )
    }
}

pub(super) fn login_slot() -> Slot {
    if std::env::var_os("CODEX_PLUS_AGY_UNIFIED_CLIENT_ID").is_some()
        || std::env::var_os("CODEX_PLUS_AGY_UNIFIED_CLIENT_SECRET").is_some() {
        Slot::Unified
    } else {
        Slot::Classic
    }
}
use super::store::{is_valid_email, normalize_email};

const AUTHORIZE_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const DEFAULT_USERINFO_URL: &str = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json";
const DEFAULT_TOKENINFO_URL: &str = "https://oauth2.googleapis.com/tokeninfo";

/// 过期前 5 分钟提前刷新。
pub const REFRESH_AHEAD_MS: u64 = 5 * 60 * 1000;

/// AGY 原生桌面登录所需的 6 项官方 scope（对齐 Prism v0.9.5 `ANTIGRAVITY_OAUTH_SCOPES`）。
pub const NATIVE_SCOPES: &[&str] = &[
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
    "https://www.googleapis.com/auth/aicode",
];

pub fn parse_scope_list(raw: &str) -> Vec<String> {
    let mut scopes: Vec<String> = raw
        .split_whitespace()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    scopes.sort();
    scopes.dedup();
    scopes
}

pub fn has_required_native_scopes(granted: &[String]) -> bool {
    NATIVE_SCOPES
        .iter()
        .all(|required| granted.iter().any(|s| s == required))
}

pub fn ensure_required_native_scopes(granted: &[String]) -> anyhow::Result<()> {
    ensure!(
        has_required_native_scopes(granted),
        "Google 授权缺少 Antigravity 桌面端必需权限（如 aicode），请重新授权并在 Google 页面勾选全部权限项"
    );
    Ok(())
}

/// OAuth token 刷新失败分类：只有 `invalid_grant` / `missing_scope` 标记账号失效；网络错误 / `invalid_client` 不误伤。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefreshError {
    InvalidGrant(String),
    MissingScope(String),
    Transient(String),
}

impl std::fmt::Display for RefreshError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidGrant(msg) | Self::MissingScope(msg) | Self::Transient(msg) => {
                write!(f, "{msg}")
            }
        }
    }
}

impl std::error::Error for RefreshError {}

/// 登录第一步结果（返回给 Tauri 命令层打开系统浏览器，前端只保存 `login_id`）。
#[derive(Debug, Clone)]
pub struct PendingNativeLogin {
    pub login_id: String,
    pub open_url: String,
}

struct ParkedLogin {
    app: App,
    listener: Arc<tokio::net::TcpListener>,
    redirect_uri: String,
    verifier: String,
    state: String,
    cancel_tx: Option<oneshot::Sender<()>>,
    cancel_rx: Option<oneshot::Receiver<()>>,
    created: Instant,
}

fn parked_logins() -> &'static Mutex<HashMap<String, ParkedLogin>> {
    static MAP: OnceLock<Mutex<HashMap<String, ParkedLogin>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 取消尚未完成的原生登录（立即释放本机回调端口与等待任务）。
pub fn cancel_login(login_id: Option<&str>) -> bool {
    let Ok(mut map) = parked_logins().lock() else {
        return false;
    };
    if let Some(id) = login_id {
        if let Some(mut entry) = map.remove(id) {
            if let Some(tx) = entry.cancel_tx.take() {
                let _ = tx.send(());
            }
            return true;
        }
        return false;
    }
    let had_any = !map.is_empty();
    for (_, mut entry) in map.drain() {
        if let Some(tx) = entry.cancel_tx.take() {
            let _ = tx.send(());
        }
    }
    had_any
}

fn build_authorize_url(
    app: &App,
    redirect_uri: &str,
    challenge: &str,
    state: &str,
    login_hint: Option<&str>,
) -> String {
    let scopes = NATIVE_SCOPES.join(" ");
    let hinted = login_hint.map(normalize_email).filter(|s| is_valid_email(s));
    let mut pairs = vec![
        ("client_id", app.id.as_str()),
        ("redirect_uri", redirect_uri),
        ("response_type", "code"),
        ("scope", scopes.as_str()),
        ("access_type", "offline"),
        ("include_granted_scopes", "true"),
        ("prompt", "select_account consent"),
        ("state", state),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
    ];
    if let Some(ref email) = hinted {
        pairs.push(("login_hint", email.as_str()));
    }
    format!("{AUTHORIZE_URL}?{}", oauth::query(&pairs))
}

/// 第一步：绑定本机临时回环端口并构造 Google OAuth 授权地址。
#[cfg(test)]
pub async fn begin_login() -> anyhow::Result<PendingNativeLogin> {
    begin_login_with_hint(None).await
}

pub async fn begin_login_with_hint(login_hint: Option<&str>) -> anyhow::Result<PendingNativeLogin> {
    begin_login_with_hint_and_slot(login_hint, None).await
}

pub async fn begin_login_with_hint_and_slot(
    login_hint: Option<&str>,
    preferred_slot: Option<Slot>,
) -> anyhow::Result<PendingNativeLogin> {
    // 清理之前的未完成登录，保证同一时刻只有一个原生 OAuth 会话在监听。
    cancel_login(None);
    let app = preferred_slot
        .and_then(|slot| App::for_slot(slot).ok())
        .map(Ok)
        .unwrap_or_else(|| App::for_slot(login_slot()))?;
    begin_with(app, login_hint).await
}

async fn begin_with(app: App, login_hint: Option<&str>) -> anyhow::Result<PendingNativeLogin> {
    let listener = oauth::bind_callback(0).await?;
    let port = listener.local_addr()?.port();
    let redirect_uri = format!(
        "http://{}:{port}{}",
        google::ANTIGRAVITY.callback_host, google::ANTIGRAVITY.callback_path
    );
    let (verifier, challenge) = oauth::pkce_pair();
    let state = oauth::random_state();
    let login_id = oauth::random_state();
    let open_url = build_authorize_url(&app, &redirect_uri, &challenge, &state, login_hint);
    let (cancel_tx, cancel_rx) = oneshot::channel();
    if let Ok(mut map) = parked_logins().lock() {
        map.retain(|_, v| v.created.elapsed() < oauth::LOGIN_TIMEOUT + Duration::from_secs(30));
        map.insert(
            login_id.clone(),
            ParkedLogin {
                app,
                listener: Arc::new(listener),
                redirect_uri,
                verifier,
                state,
                cancel_tx: Some(cancel_tx),
                cancel_rx: Some(cancel_rx),
                created: Instant::now(),
            },
        );
    }
    Ok(PendingNativeLogin { login_id, open_url })
}

/// 第二步：等待浏览器回调，用授权码换取 token，核验必需的 6 项原生 scope，再调用 Google userinfo 核验真实邮箱。
pub async fn finish_login(
    http: &reqwest::Client,
    login_id: &str,
) -> anyhow::Result<(String, NativeCredential)> {
    finish_login_with_urls_and_tokeninfo(
        http,
        login_id,
        DEFAULT_TOKEN_URL,
        DEFAULT_USERINFO_URL,
        Some(DEFAULT_TOKENINFO_URL),
    )
    .await
}

#[cfg(test)]
async fn finish_login_with_urls(
    http: &reqwest::Client,
    login_id: &str,
    token_url: &str,
    userinfo_url: &str,
) -> anyhow::Result<(String, NativeCredential)> {
    finish_login_with_urls_and_tokeninfo(http, login_id, token_url, userinfo_url, None).await
}

async fn finish_login_with_urls_and_tokeninfo(
    http: &reqwest::Client,
    login_id: &str,
    token_url: &str,
    userinfo_url: &str,
    tokeninfo_url: Option<&str>,
) -> anyhow::Result<(String, NativeCredential)> {
    let (listener, redirect_uri, verifier, expected_state, cancel_rx, app) = {
        let mut map = parked_logins()
            .lock()
            .map_err(|_| anyhow::anyhow!("登录状态异常"))?;
        let Some(entry) = map.get_mut(login_id) else {
            bail!("这次登录已取消或已失效，请重新发起登录");
        };
        let Some(rx) = entry.cancel_rx.take() else {
            bail!("这次登录已在进行中");
        };
        (
            Arc::clone(&entry.listener),
            entry.redirect_uri.clone(),
            entry.verifier.clone(),
            entry.state.clone(),
            rx,
            App { slot: entry.app.slot, id: entry.app.id.clone(), secret: entry.app.secret.clone() },
        )
    };

    let callback_result = tokio::select! {
        _ = cancel_rx => {
            Err(anyhow::anyhow!("已取消登录"))
        }
        res = oauth::wait_callback(&listener, google::ANTIGRAVITY.callback_path, &expected_state) => {
            res
        }
    };

    // 无论成功/失败/取消，立即清理停车位并关闭监听。
    if let Ok(mut map) = parked_logins().lock() {
        map.remove(login_id);
    }
    drop(listener);

    let params = callback_result.context("浏览器登录已取消、超时或回调无效")?;
    let code = params.get("code").cloned().unwrap_or_default();
    ensure!(!code.is_empty(), "Google 没有返回授权码");

    let token_reply = oauth::post_form(
        http,
        token_url,
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", &redirect_uri),
            ("client_id", app.id.as_str()),
            ("client_secret", app.secret.as_str()),
            ("code_verifier", &verifier),
        ],
    )
    .await
    .context("Google 登录换取 token 失败")?;

    let mut cred = parse_token_response(&token_reply, None)?;
    cred.metadata.slot = app.slot;
    ensure!(
        !cred.refresh_token.is_empty(),
        "Google 没有返回 refresh token，请重新登录并勾选同意授权"
    );
    if token_reply.get("scope").is_some() {
        ensure_required_native_scopes(&cred.granted_scopes)?;
    } else if let Some(ti_url) = tokeninfo_url {
        cred.granted_scopes = fetch_token_scopes(http, ti_url, &cred.access_token).await?;
        ensure_required_native_scopes(&cred.granted_scopes)?;
    }
    let email = fetch_userinfo_email(http, userinfo_url, &cred.access_token).await?;
    Ok((email, cred))
}

/// 抽象 OAuth 客户端，便于在切换集成测试里使用 `wiremock` 或无网桩。
#[async_trait::async_trait]
pub trait NativeOAuthClient: Send + Sync {
    async fn refresh(&self, slot: Slot, refresh_token: &str) -> Result<NativeCredential, RefreshError>;
    async fn userinfo_email(&self, access_token: &str) -> anyhow::Result<String>;
    async fn token_scopes(&self, access_token: &str) -> anyhow::Result<Vec<String>>;
}

pub struct HttpNativeOAuthClient {
    http: reqwest::Client,
    token_url: String,
    userinfo_url: String,
    tokeninfo_url: String,
}

impl HttpNativeOAuthClient {
    pub fn new(http: reqwest::Client) -> Self {
        Self::with_urls(http, DEFAULT_TOKEN_URL, DEFAULT_USERINFO_URL)
    }

    pub fn with_urls(
        http: reqwest::Client,
        token_url: impl Into<String>,
        userinfo_url: impl Into<String>,
    ) -> Self {
        Self {
            http,
            token_url: token_url.into(),
            userinfo_url: userinfo_url.into(),
            tokeninfo_url: DEFAULT_TOKENINFO_URL.into(),
        }
    }
}

#[async_trait::async_trait]
impl NativeOAuthClient for HttpNativeOAuthClient {
    async fn refresh(&self, slot: Slot, refresh_token: &str) -> Result<NativeCredential, RefreshError> {
        let app = App::for_slot(slot).map_err(|e| RefreshError::Transient(e.to_string()))?;
        refresh_token_with_url(&self.http, &self.token_url, refresh_token, &app).await
    }

    async fn userinfo_email(&self, access_token: &str) -> anyhow::Result<String> {
        fetch_userinfo_email(&self.http, &self.userinfo_url, access_token).await
    }

    async fn token_scopes(&self, access_token: &str) -> anyhow::Result<Vec<String>> {
        fetch_token_scopes(&self.http, &self.tokeninfo_url, access_token).await
    }
}

async fn refresh_token_with_url(
    http: &reqwest::Client,
    token_url: &str,
    refresh_token: &str,
    app: &App,
) -> Result<NativeCredential, RefreshError> {
    if refresh_token.trim().is_empty() {
        return Err(RefreshError::InvalidGrant("缺少 refresh token，请重新授权".into()));
    }
    let response = http
        .post(token_url)
        .header("content-type", "application/x-www-form-urlencoded")
        .header("accept", "application/json")
        .body(oauth::query(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("client_id", app.id.as_str()),
            ("client_secret", app.secret.as_str()),
        ]))
        .send()
        .await
        .map_err(|e| RefreshError::Transient(format!("无法连接 Google 认证服务：{e}")))?;

    let status = response.status().as_u16();
    // 读取失败或响应过大都保留本地授权。只有明确的 invalid_grant 才判定凭据失效。
    let text = read_response_text(response, RESPONSE_BODY_LIMIT)
        .await
        .map_err(|_| RefreshError::Transient("Google 刷新响应读取失败或超过大小限制".into()))?;
    if !(200..300).contains(&status) {
        let error_code = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_ascii_lowercase))
            .unwrap_or_default();
        if error_code == "invalid_grant" {
            return Err(RefreshError::InvalidGrant(
                "账号授权已失效（invalid_grant），请重新授权".into(),
            ));
        }
        return Err(RefreshError::Transient(format!("刷新 Google 凭据失败（HTTP {status}）")));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| RefreshError::Transient("Google 刷新响应不是合法 JSON".into()))?;
    let mut next = parse_token_response(&value, Some(refresh_token))
        .map_err(|e| RefreshError::Transient(e.to_string()))?;
    next.metadata.slot = app.slot;
    if value.get("scope").is_some() && !has_required_native_scopes(&next.granted_scopes) {
        return Err(RefreshError::MissingScope(
            "保存的授权缺少 Antigravity 桌面端必需权限（aicode），请重新授权".into(),
        ));
    }
    Ok(next)
}

pub async fn fetch_token_scopes(
    http: &reqwest::Client,
    tokeninfo_url: &str,
    access_token: &str,
) -> anyhow::Result<Vec<String>> {
    let value = oauth::post_form(http, tokeninfo_url, &[("access_token", access_token)])
        .await
        .context("无法连接 Google 核验账号授权权限范围")?;
    let raw = value
        .get("scope")
        .or_else(|| value.get("scopes"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let scopes = parse_scope_list(raw);
    ensure!(!scopes.is_empty(), "未能从 Google 获取有效的账号权限范围");
    Ok(scopes)
}

pub async fn fetch_userinfo_email(
    http: &reqwest::Client,
    userinfo_url: &str,
    access_token: &str,
) -> anyhow::Result<String> {
    let response = http
        .get(userinfo_url)
        .bearer_auth(access_token)
        .send()
        .await
        .context("无法连接 Google 核验账号邮箱")?;
    let value = oauth::read_json(response).await.context("无法核验 Google 账号，请重新授权")?;
    ensure!(value.get("verified_email").and_then(Value::as_bool) == Some(true),
            "Google 账号邮箱尚未验证");
    let email = normalize_email(
        value
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    ensure!(is_valid_email(&email), "未能从 Google 获取有效的账号邮箱");
    Ok(email)
}

fn parse_token_response(
    value: &Value,
    fallback_refresh_token: Option<&str>,
) -> anyhow::Result<NativeCredential> {
    let access_token = value
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    ensure!(!access_token.is_empty(), "Google 响应缺少 access_token");
    let refresh_token = value
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| fallback_refresh_token.map(ToOwned::to_owned))
        .unwrap_or_default();
    let expires_in = value
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(3600);
    let expires_at_ms = oauth::now_ms().saturating_add(expires_in.saturating_mul(1000));
    let id_token = value
        .get("id_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let granted_scopes = value
        .get("scope")
        .and_then(Value::as_str)
        .map(parse_scope_list)
        .unwrap_or_default();
    Ok(NativeCredential {
        access_token,
        refresh_token,
        expires_at_ms,
        id_token,
        granted_scopes,
        metadata: Default::default(),
    })
}

pub fn needs_refresh(cred: &NativeCredential, now_ms: u64) -> bool {
    cred.access_token.trim().is_empty() || cred.expires_at_ms <= now_ms.saturating_add(REFRESH_AHEAD_MS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn agy_native_oauth_callback_and_cancel_are_local_only() {
        let server = MockServer::start().await;
        Mock::given(method("POST")).and(path("/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token":"fixture", "refresh_token":"fixture-r", "expires_in":3600
            }))).mount(&server).await;
        Mock::given(method("GET")).and(path("/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "email":"alpha@example.invalid", "verified_email":true
            }))).mount(&server).await;

        let local = reqwest::Client::builder().no_proxy().build().unwrap();
        let login = begin_login().await.unwrap();
        assert!(cancel_login(Some(&login.login_id)));
        assert!(!cancel_login(Some(&login.login_id)));
        let login = begin_login().await.unwrap();
        let url = reqwest::Url::parse(&login.open_url).unwrap();
        let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
        let base = params["redirect_uri"].replace("localhost", "127.0.0.1");
        assert!(base.starts_with("http://127.0.0.1:"));
        let token = format!("{}/token", server.uri());
        let profile = format!("{}/profile", server.uri());
        let roundtrip = async {
            let (result, _) = tokio::join!(
                finish_login_with_urls(&local, &login.login_id, &token, &profile),
                async {
                    local.get(format!("{base}?state=stale&code=wrong")).send().await.unwrap();
                    local.get(format!("{base}?state={}&code=ok", params["state"])).send().await.unwrap();
                }
            );
            assert_eq!(result.unwrap().0, "alpha@example.invalid");
            assert!(!cancel_login(Some(&login.login_id)));
        };
        tokio::time::timeout(Duration::from_secs(10), roundtrip).await.unwrap();
    }

    #[tokio::test]
    async fn agy_native_unified_client_kept_for_authorization_and_refresh() {
        assert!(App::unified(&App::classic().id, "fixture").is_err());
        let app = App { slot: Slot::Unified, id: "synthetic-unified".into(), secret: "fixture".into() };
        let url = build_authorize_url(&app, "http://localhost:12345/oauth-callback", "chal", "st", None);
        assert!(url.contains("client_id=synthetic-unified"));
        assert!(!url.contains("fixture"));
        let server = MockServer::start().await;
        Mock::given(method("POST")).and(path("/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token":"fresh", "expires_in":3600
            }))).expect(1).mount(&server).await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let fresh = refresh_token_with_url(&http, &format!("{}/token",server.uri()), "fixture-r", &app).await.unwrap();
        assert_eq!(fresh.metadata.slot, Slot::Unified);
        let request = server.received_requests().await.unwrap();
        assert!(String::from_utf8_lossy(&request[0].body).contains("client_id=synthetic-unified"));
    }

    #[test]
    fn authorize_url_includes_aicode_scope_and_select_account_consent() {
        let url = build_authorize_url(
            &App::classic(),
            "http://localhost:12345/oauth-callback",
            "chal",
            "st",
            Some("Alice@Example.invalid"),
        );
        assert!(url.contains("aicode"));
        assert!(url.contains("include_granted_scopes=true"));
        assert!(url.contains("login_hint=alice%40example.invalid"));
        assert!(url.contains("select_account%20consent"));
        assert!(url.contains("access_type=offline"));
        assert!(url.contains("code_challenge_method=S256"));
    }

    #[tokio::test]
    async fn refresh_and_login_reject_tokens_missing_aicode_scope() {
        let five_scopes = NATIVE_SCOPES
            .iter()
            .copied()
            .filter(|s| !s.ends_with("/aicode"))
            .collect::<Vec<_>>()
            .join(" ");
        let six_scopes = NATIVE_SCOPES.join(" ");
        assert!(!has_required_native_scopes(&parse_scope_list(&five_scopes)));
        assert!(has_required_native_scopes(&parse_scope_list(&six_scopes)));

        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/missing-aicode"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": "ya29.no-aicode",
                "expires_in": 3600,
                "scope": five_scopes
            })))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/tokeninfo-missing"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "scope": five_scopes
            })))
            .mount(&server)
            .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let err = refresh_token_with_url(
            &http,
            &format!("{}/missing-aicode", server.uri()),
            "r1",
            &App::classic(),
        )
        .await
        .err()
        .expect("missing aicode must fail");
        assert!(matches!(err, RefreshError::MissingScope(_)));

        let fetched = fetch_token_scopes(
            &http,
            &format!("{}/tokeninfo-missing", server.uri()),
            "ya29.no-aicode",
        )
        .await
        .unwrap();
        assert!(ensure_required_native_scopes(&fetched).is_err());
    }

    #[tokio::test]
    async fn agy_native_oversized_refresh_response_keeps_login_recoverable() {
        let server = MockServer::start().await;
        let mut body = br#"{"error":"invalid_grant"}"#.to_vec();
        body.resize(RESPONSE_BODY_LIMIT + 1, b' ');
        Mock::given(method("POST"))
            .and(path("/oversized"))
            .respond_with(ResponseTemplate::new(400).set_body_bytes(body))
            .mount(&server)
            .await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let result = refresh_token_with_url(
            &http, &format!("{}/oversized", server.uri()), "fixture", &App::classic(),
        ).await;
        assert!(matches!(result, Err(RefreshError::Transient(_))));
    }

    #[tokio::test]
    async fn refresh_classifies_invalid_grant_separately_from_transient_errors() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/invalid-grant"))
            .respond_with(
                ResponseTemplate::new(400)
                    .set_body_json(serde_json::json!({"error": "invalid_grant"})),
            )
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/invalid-client"))
            .respond_with(
                ResponseTemplate::new(401)
                    .set_body_json(serde_json::json!({"error": "invalid_client"})),
            )
            .mount(&server)
            .await;

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let err1 = refresh_token_with_url(&http, &format!("{}/invalid-grant", server.uri()), "r1", &App::classic())
            .await
            .err().expect("mock failure");
        assert!(matches!(err1, RefreshError::InvalidGrant(_)));

        let err2 = refresh_token_with_url(&http, &format!("{}/invalid-client", server.uri()), "r1", &App::classic())
            .await
            .err().expect("mock failure");
        assert!(matches!(err2, RefreshError::Transient(_)));
    }
}
