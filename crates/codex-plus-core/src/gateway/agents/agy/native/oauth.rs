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

use crate::gateway::subscriptions::{google, oauth};

use super::cred::NativeCredential;
use super::store::{is_valid_email, normalize_email};

const AUTHORIZE_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const DEFAULT_USERINFO_URL: &str = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json";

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

/// OAuth token 刷新失败分类：只有 `invalid_grant` 标记账号失效；网络错误 / `invalid_client` 不误伤。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefreshError {
    InvalidGrant(String),
    Transient(String),
}

impl std::fmt::Display for RefreshError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidGrant(msg) => write!(f, "{msg}"),
            Self::Transient(msg) => write!(f, "{msg}"),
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

pub fn build_authorize_url(redirect_uri: &str, challenge: &str, state: &str) -> String {
    format!(
        "{AUTHORIZE_URL}?{}",
        oauth::query(&[
            ("client_id", google::ANTIGRAVITY.client_id),
            ("redirect_uri", redirect_uri),
            ("response_type", "code"),
            ("scope", &NATIVE_SCOPES.join(" ")),
            ("access_type", "offline"),
            ("prompt", "select_account consent"),
            ("state", state),
            ("code_challenge", challenge),
            ("code_challenge_method", "S256"),
        ])
    )
}

/// 第一步：绑定本机临时回环端口并构造 Google OAuth 授权地址。
pub async fn begin_login() -> anyhow::Result<PendingNativeLogin> {
    // 清理之前的未完成登录，保证同一时刻只有一个原生 OAuth 会话在监听。
    cancel_login(None);
    let listener = oauth::bind_callback(0).await?;
    let port = listener.local_addr()?.port();
    let redirect_uri = format!(
        "http://{}:{port}{}",
        google::ANTIGRAVITY.callback_host, google::ANTIGRAVITY.callback_path
    );
    let (verifier, challenge) = oauth::pkce_pair();
    let state = oauth::random_state();
    let login_id = oauth::random_state();
    let open_url = build_authorize_url(&redirect_uri, &challenge, &state);
    let (cancel_tx, cancel_rx) = oneshot::channel();
    if let Ok(mut map) = parked_logins().lock() {
        map.retain(|_, v| v.created.elapsed() < oauth::LOGIN_TIMEOUT + Duration::from_secs(30));
        map.insert(
            login_id.clone(),
            ParkedLogin {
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

/// 第二步：等待浏览器回调，用授权码换取 token，再调用 Google userinfo 核验真实邮箱。
pub async fn finish_login(
    http: &reqwest::Client,
    login_id: &str,
) -> anyhow::Result<(String, NativeCredential)> {
    finish_login_with_urls(http, login_id, DEFAULT_TOKEN_URL, DEFAULT_USERINFO_URL).await
}

async fn finish_login_with_urls(
    http: &reqwest::Client,
    login_id: &str,
    token_url: &str,
    userinfo_url: &str,
) -> anyhow::Result<(String, NativeCredential)> {
    let (listener, redirect_uri, verifier, expected_state, cancel_rx) = {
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
            ("client_id", google::ANTIGRAVITY.client_id),
            ("client_secret", google::ANTIGRAVITY.client_secret),
            ("code_verifier", &verifier),
        ],
    )
    .await
    .context("Google 登录换取 token 失败")?;

    let cred = parse_token_response(&token_reply, None)?;
    ensure!(
        !cred.refresh_token.is_empty(),
        "Google 没有返回 refresh token，请重新登录并勾选同意授权"
    );
    let email = fetch_userinfo_email(http, userinfo_url, &cred.access_token).await?;
    Ok((email, cred))
}

/// 抽象 OAuth 客户端，便于在切换集成测试里使用 `wiremock` 或无网桩。
#[async_trait::async_trait]
pub trait NativeOAuthClient: Send + Sync {
    async fn refresh(&self, refresh_token: &str) -> Result<NativeCredential, RefreshError>;
    async fn userinfo_email(&self, access_token: &str) -> anyhow::Result<String>;
}

pub struct HttpNativeOAuthClient {
    http: reqwest::Client,
    token_url: String,
    userinfo_url: String,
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
        }
    }
}

#[async_trait::async_trait]
impl NativeOAuthClient for HttpNativeOAuthClient {
    async fn refresh(&self, refresh_token: &str) -> Result<NativeCredential, RefreshError> {
        refresh_token_with_url(&self.http, &self.token_url, refresh_token).await
    }

    async fn userinfo_email(&self, access_token: &str) -> anyhow::Result<String> {
        fetch_userinfo_email(&self.http, &self.userinfo_url, access_token).await
    }
}

pub async fn refresh_token_with_url(
    http: &reqwest::Client,
    token_url: &str,
    refresh_token: &str,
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
            ("client_id", google::ANTIGRAVITY.client_id),
            ("client_secret", google::ANTIGRAVITY.client_secret),
        ]))
        .send()
        .await
        .map_err(|e| RefreshError::Transient(format!("无法连接 Google 认证服务：{e}")))?;

    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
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
    parse_token_response(&value, Some(refresh_token))
        .map_err(|e| RefreshError::Transient(e.to_string()))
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
    Ok(NativeCredential {
        access_token,
        refresh_token,
        expires_at_ms,
        id_token,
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

    #[test]
    fn authorize_url_includes_aicode_scope_and_select_account_consent() {
        let url = build_authorize_url("http://localhost:12345/oauth-callback", "chal", "st");
        assert!(url.contains("aicode"));
        assert!(url.contains("select_account%20consent"));
        assert!(url.contains("access_type=offline"));
        assert!(url.contains("code_challenge_method=S256"));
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
        let err1 = refresh_token_with_url(&http, &format!("{}/invalid-grant", server.uri()), "r1")
            .await
            .err().expect("mock failure");
        assert!(matches!(err1, RefreshError::InvalidGrant(_)));

        let err2 = refresh_token_with_url(&http, &format!("{}/invalid-client", server.uri()), "r1")
            .await
            .err().expect("mock failure");
        assert!(matches!(err2, RefreshError::Transient(_)));
    }
}
