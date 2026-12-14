//! Antigravity：用 Antigravity 的 Google 登录调用它的 Code Assist 端点
//! （`daily-cloudcode-pa.googleapis.com`），模型含 Gemini、Claude 等。
//!
//! - 登录：浏览器 Google 登录（Antigravity 的 OAuth 客户端，本机回调 `/oauth-callback`）；
//!   粘贴 refresh token 或凭据 JSON（Antigravity 的登录在系统钥匙串里，不做本机导入）。
//! - 项目：按 Antigravity 的流程 loadCodeAssist / onboardUser 自动分配，个人账号也可以用。
//! - 模型：fetchAvailableModels 列出这个账号能用的模型（去掉补全专用、停用的），拉不到时用默认列表。

use anyhow::bail;
use serde_json::Value;

use crate::gateway::subscriptions::google::{self, ANTIGRAVITY, GoogleCredentials, Setup};
use crate::gateway::subscriptions::{ChatStream, LoginDone, LoginMethod, LoginStart, Subscription};

pub struct Antigravity;

pub const VERIFY_MESSAGE: &str = "Antigravity 返回 403。请在 Google 官方页面完成账号验证，再在 Codex++ 重新登录此 AGY 订阅。";
const VERIFY_FLAG: &str = "codex_plus_agy_verification_required";

/// 只识别明确的 Google 账号验证要求。项目、地区、套餐类 403 保留原错误。
pub fn verification_challenge(status: u16, body: &str) -> bool {
    if status != 403 { return false; }
    let message = |text: &str| text.to_ascii_lowercase().contains("verify your account to continue");
    let Ok(value) = serde_json::from_str::<Value>(body) else { return message(body) };
    let error = value.get("error").unwrap_or(&value);
    error.get("message").and_then(Value::as_str).or_else(|| error.as_str()).is_some_and(message)
        || error.get("details").and_then(Value::as_array).is_some_and(|items| {
            items.iter().any(|d| d["reason"] == "VALIDATION_REQUIRED" || d["reason"] == "ACCOUNT_VERIFICATION_REQUIRED")
        })
}

pub fn needs_verification(relay: &crate::settings::RelayProfile) -> bool {
    relay.auth_contents.contains(VERIFY_FLAG)
        && serde_json::from_str::<Value>(&relay.auth_contents).is_ok_and(|auth| {
            auth[crate::gateway::accounts::ACCOUNT_KIND_FIELD] == "sub:antigravity" && auth[VERIFY_FLAG] == true
        })
}

/// 只标记发出本次请求的授权。重新登录会整体替换 auth_contents，普通模型同步不会解除验证。
pub(super) fn mark_verification(
    store: &crate::gateway::store::GatewayStore, id: &str, credentials: &Value,
) -> anyhow::Result<()> {
    store.update(|gateway| {
        let Some(p) = gateway.providers.iter_mut().find(|p| p.relay.id == id) else { return Ok(()) };
        let Ok(mut auth) = serde_json::from_str::<Value>(&p.relay.auth_contents) else { return Ok(()) };
        if auth[crate::gateway::accounts::ACCOUNT_KIND_FIELD] == "sub:antigravity"
            && credentials.is_object() && auth.get("credentials") == Some(credentials)
        {
            auth[VERIFY_FLAG] = Value::Bool(true);
            p.relay.auth_contents = serde_json::to_string(&auth)?;
        }
        Ok(())
    })?;
    Ok(())
}

/// 拉不到模型列表时用的。
pub const DEFAULT_MODELS: &[&str] = &[
    "gemini-3.8-flash-high",
    "gemini-3.8-flash-medium",
    "gemini-3.8-flash-low",
    "gemini-3-flash",
    "gemini-3.5-flash-lite",
    "claude-sonnet-4-6",
    "claude-opus-4-6-thinking",
    "gpt-oss-120b-medium",
];

/// 列表里有、但不是给对话用的模型。
const HIDDEN_MODELS: &[&str] = &["gemini-2.5-flash-thinking", "gemini-2.5-pro"];

/// fetchAvailableModels 的答复 → 模型列表：去掉补全专用（`chat_*` / `tab_*`）、停用的、没有显示名的
/// 内部模型和画图模型；按 Antigravity 模型选择器的顺序排，其余按 id。
pub fn parse_available_models(value: &Value) -> Vec<String> {
    let Some(models) = value.get("models").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut rank: Vec<String> = Vec::new();
    for sort in value
        .get("agentModelSorts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        for group in sort
            .get("groups")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            for id in group
                .get("modelIds")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(id) = id.as_str()
                    && !rank.iter().any(|known| known == id)
                {
                    rank.push(id.to_string());
                }
            }
        }
    }
    // A tiered backend can have a display name even though it is absent from
    // the selector. Keep the selectable level, not the duplicate backing ID.
    let tiered = value.get("tieredModelIds").and_then(Value::as_array);
    let mut out: Vec<String> = models
        .iter()
        .filter(|(id, info)| {
            !id.starts_with("chat_")
                && !id.starts_with("tab_")
                && !id.contains("-image")
                && !(id.contains("-tiered-") && !rank.contains(id)
                    && tiered.is_some_and(|items| items.iter().any(|v| v.as_str() == Some(id.as_str())))
                    && rank.contains(&id.replace("-tiered-", "-")))
                && !HIDDEN_MODELS.contains(&id.as_str())
                && !info
                    .get("disabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                && info
                    .get("displayName")
                    .and_then(Value::as_str)
                    .is_some_and(|name| !name.is_empty())
        })
        .map(|(id, _)| id.clone())
        .collect();
    out.sort_by(|left, right| {
        let place = |id: &String| {
            rank.iter()
                .position(|known| known == id)
                .unwrap_or(usize::MAX)
        };
        place(left).cmp(&place(right)).then_with(|| left.cmp(right))
    });
    out
}

fn default_models() -> Vec<String> {
    DEFAULT_MODELS
        .iter()
        .map(|model| model.to_string())
        .collect()
}

// 同步预览必须使用真实目录。登录时允许的兜底列表不能用于建议用户移除模型。
async fn live_models(
    http: &reqwest::Client,
    credentials: &GoogleCredentials,
) -> anyhow::Result<Vec<String>> {
    live_models_at(http, credentials, ANTIGRAVITY.base).await
}

async fn live_models_at(
    http: &reqwest::Client, credentials: &GoogleCredentials, base: &str,
) -> anyhow::Result<Vec<String>> {
    let reply = ANTIGRAVITY.call(
        http,
        base,
        "fetchAvailableModels",
        &credentials.access_token,
        &serde_json::json!({ "project": credentials.project_id }),
        &[],
    ).await?;
    let models = parse_available_models(&reply);
    if models.is_empty() {
        bail!("Antigravity 没有返回可识别的模型，已保留当前列表");
    }
    Ok(models)
}

pub(crate) async fn sync_models(
    relay: &crate::settings::RelayProfile,
    value: &Value,
) -> anyhow::Result<Vec<String>> {
    let credentials = GoogleCredentials::from_value(value)?;
    if credentials.project_id.trim().is_empty() {
        bail!("Antigravity 订阅缺少项目，请重新登录该订阅");
    }
    if credentials.access_token.is_empty() || super::oauth::expiring(value, "expires_at", 0) {
        bail!("Antigravity 订阅登录已过期，请重新登录该订阅后同步");
    }
    let http = crate::http_client::relay_client_for_request("", relay, ANTIGRAVITY.base, false)?;
    live_models(&http, &credentials).await
}

#[async_trait::async_trait]
impl Subscription for Antigravity {
    fn id(&self) -> &'static str {
        "antigravity"
    }

    fn name(&self) -> &'static str {
        "Antigravity"
    }

    fn login_methods(&self) -> &'static [LoginMethod] {
        &[LoginMethod::Browser, LoginMethod::Paste]
    }

    fn note(&self) -> &'static str {
        "用 Antigravity 的 Google 登录调用它的 Gemini、Claude 等模型，个人账号也可以用。注意：Google 可能停用它发现在 Antigravity 之外使用的账号，请用可以承受损失的账号。也可以粘贴 refresh token（1// 开头）或凭据 JSON。"
    }

    async fn begin_login(
        &self,
        _http: &reqwest::Client,
        method: LoginMethod,
        input: &str,
    ) -> anyhow::Result<LoginStart> {
        match method {
            LoginMethod::Browser => ANTIGRAVITY.begin_browser("").await,
            LoginMethod::Paste => google::begin_pasted(&ANTIGRAVITY, input).await,
            LoginMethod::ImportLocal | LoginMethod::DeviceCode => {
                bail!("Antigravity 只支持浏览器登录或粘贴凭据")
            }
        }
    }

    async fn finish_login(
        &self,
        http: &reqwest::Client,
        start: &LoginStart,
    ) -> anyhow::Result<LoginDone> {
        ANTIGRAVITY.finish(http, start).await
    }

    async fn refresh(
        &self,
        http: &reqwest::Client,
        credentials: &Value,
    ) -> anyhow::Result<Option<Value>> {
        ANTIGRAVITY.refresh(http, credentials).await
    }

    async fn models(
        &self,
        http: &reqwest::Client,
        credentials: &Value,
    ) -> anyhow::Result<Vec<String>> {
        let Ok(mut credentials) = GoogleCredentials::from_value(credentials) else {
            return Ok(default_models());
        };
        if credentials.project_id.is_empty() {
            match ANTIGRAVITY.setup(http, &credentials).await {
                Ok(Setup::Ready { project, .. }) => credentials.project_id = project,
                _ => return Ok(default_models()),
            }
        }
        Ok(live_models(http, &credentials).await.unwrap_or_else(|_| default_models()))
    }

    async fn chat(
        &self,
        http: &reqwest::Client,
        credentials: &Value,
        request: Value,
    ) -> anyhow::Result<ChatStream> {
        ANTIGRAVITY.chat(http, credentials, request).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn agy_live_models_sends_current_client_header_and_keeps_gemini_four() {
        use wiremock::{Mock, MockServer, ResponseTemplate, matchers::{method, path}};
        let server = MockServer::start().await;
        Mock::given(method("POST")).and(path("/v1internal:fetchAvailableModels"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "models":{"gemini-4-neon-medium":{"displayName":"Gemini 4 Neon Medium"}}
            }))).expect(1).mount(&server).await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let credentials = GoogleCredentials {
            project_id: "demo".into(), access_token: "synthetic".into(), ..Default::default()
        };
        let models = live_models_at(&client, &credentials, &server.uri()).await.unwrap();
        assert_eq!(models, ["gemini-4-neon-medium"]);
        let received = server.received_requests().await.unwrap();
        let ua = received[0].headers.get("user-agent").unwrap().to_str().unwrap();
        assert_eq!(ua, ANTIGRAVITY.user_agent(""));
        let version = ua.strip_prefix("antigravity/hub/").unwrap().split_whitespace().next().unwrap();
        use crate::codex_cli_version::CodexVersion;
        assert!(CodexVersion::parse(version).unwrap() >= CodexVersion::parse("2.40.0").unwrap());
        assert_eq!(received[0].body_json::<Value>().unwrap(), json!({"project":"demo"}));
    }

    #[test]
    fn available_models_are_filtered_and_ranked() {
        let value = json!({
            "models": {
                "gemini-3-flash": { "displayName": "Gemini 3 Flash" },
                "tab_flash_lite_preview": {},
                "chat_20706": {},
                "gemini-3.8-flash-high": { "displayName": "Gemini 3.8 Flash (High)" },
                "claude-sonnet-4-6": { "displayName": "Claude Sonnet 4.6 (Thinking)" },
                "gemini-3.8-flash-tiered": {},
                "gemini-3.1-flash-image": { "displayName": "Gemini 3.1 Flash Image" },
                "gemini-2.5-flash-thinking": { "displayName": "x" },
                "gemini-4-argon-disabled": { "displayName": "Argon", "disabled": true },
                "gpt-oss-120b-medium": { "displayName": "GPT-OSS 120B (Medium)" },
            },
            "agentModelSorts": [{ "groups": [{ "modelIds": ["gemini-3.8-flash-high", "claude-sonnet-4-6", "gpt-oss-120b-medium"] }] }],
        });
        assert_eq!(
            parse_available_models(&value),
            vec![
                "gemini-3.8-flash-high",
                "claude-sonnet-4-6",
                "gpt-oss-120b-medium",
                "gemini-3-flash"
            ]
        );
        assert!(parse_available_models(&json!({})).is_empty());
    }

    #[test]
    fn agy_240_shows_eleven_gemini_four_choices_without_tiered_duplicates() {
        let mut models = json!({
            "gemini-4-hydrogen-sonar": {},
            "gemini-4-hydrogen-tiered-high": {"displayName":"Hydrogen (High)"},
            "gemini-4-hydrogen-tiered-xhigh": {"displayName":"Hydrogen (Extra)"}
        });
        let mut choices = Vec::new();
        for family in ["neon", "carbon", "hydrogen"] {
            for level in ["low", "medium", "high", "xhigh"] {
                if family == "carbon" && level == "xhigh" { continue; }
                let id = format!("gemini-4-{family}-{level}");
                models[id.as_str()] = json!({"displayName": id});
                choices.push(id);
            }
        }
        let value = json!({
            "models": models,
            "tieredModelIds": ["gemini-4-hydrogen-tiered-high", "gemini-4-hydrogen-tiered-xhigh"],
            "agentModelSorts": [{"groups":[{"modelIds":choices}]}]
        });
        assert_eq!(choices.len(), 11);
        assert_eq!(parse_available_models(&value), choices);
    }

    #[test]
    fn note_warns_about_account_risk() {
        assert!(Antigravity.note().contains("可以承受损失的账号"));
    }
}

#[cfg(test)]
mod verification_tests {
    use super::*;
    use crate::gateway::{apply, quota, store::GatewayStore};
    use crate::settings::RelayProfile;
    use serde_json::json;

    #[tokio::test]
    async fn agy_verification_response_preserves_403_without_echoing_private_details() {
        use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
        let server = MockServer::start().await;
        Mock::given(method("POST")).respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "error": {"message": "Verify your account to continue.", "details": [
                {"reason": "VALIDATION_REQUIRED", "metadata": {"validation_url": "https://example.invalid/private"}}
            ]}
        }))).expect(1).mount(&server).await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let response = http.post(server.uri()).send().await.unwrap();
        let error = crate::gateway::subscriptions::chat::upstream_failure(response, "Antigravity").await;
        let err = error.downcast_ref::<crate::gateway::subscriptions::SubscriptionError>().unwrap();
        assert_eq!(err.status, 403);
        assert_eq!(error.to_string(), VERIFY_MESSAGE);
        assert!(!err.message.contains("private"));
    }

    #[test]
    fn agy_verify_403_is_not_a_generic_failure_and_stops_only_that_login() {
        assert!(verification_challenge(403, r#"{"error":{"message":"Verify your account to continue."}}"#));
        assert!(verification_challenge(403, r#"{"error":{"details":[{"reason":"VALIDATION_REQUIRED"}]}}"#));
        assert!(!verification_challenge(401, "Verify your account to continue."));
        assert!(!verification_challenge(403, "Permission denied for project"));
        let dir = tempfile::tempdir().unwrap();
        let store = GatewayStore::at(dir.path().join("gateway.json"));
        let login = |n| json!({"codex_plus_account":"sub:antigravity","credentials":{"generation":n}}).to_string();
        let mut ids = vec![];
        for n in [1, 2] {
            let relay = RelayProfile { name: "demo".into(), auth_contents: login(n), ..Default::default() };
            ids.push(apply::add_provider(&store, relay, "login:sub:antigravity", None).unwrap().1);
        }
        let stale = json!({"generation":1});
        mark_verification(&store, &ids[0], &stale).unwrap();
        let current = store.load().unwrap();
        let blocked = quota::dispatch_decision(&current, &current.providers[0].relay).unwrap_err();
        assert_eq!(blocked.status, 403);
        assert_eq!(blocked.message, VERIFY_MESSAGE);
        assert!(quota::dispatch_decision(&current, &current.providers[1].relay).is_ok());
        store.update(|g| { g.providers[0].relay.auth_contents = login(3); Ok(()) }).unwrap();
        mark_verification(&store, &ids[0], &stale).unwrap();
        assert!(!needs_verification(&store.load().unwrap().providers[0].relay));
    }
}
