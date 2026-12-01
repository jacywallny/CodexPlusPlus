//! 原生输入预测（实验）的运行时投影；只输出布尔值，不把供应商地址或凭据送入补丁。

use crate::settings::BackendSettings;
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeSettings {
    pub enhancements_enabled: bool,
    pub codex_app_native_predictions: bool,
    /// 当前生效配置是否为本机自定义 API（含通过 Codex++ 网关保留登录态的连接）。
    pub native_predictions_local_api_configured: bool,
}

pub(crate) fn runtime_settings(settings: &BackendSettings) -> RuntimeSettings {
    runtime_settings_with_local_api(
        settings,
        std::fs::read_to_string(crate::codex_home::default_codex_home_dir().join("config.toml"))
            .ok()
            .is_some_and(|contents| local_api_configured(&contents)),
    )
}

fn local_api_configured(contents: &str) -> bool {
    crate::native_fast::responses_provider_config(contents).is_some_and(|(native_auth, url)| {
        !native_auth || crate::protocol_proxy::is_managed_protocol_proxy_base_url(url.as_str())
    })
}

pub(crate) fn runtime_settings_with_local_api(
    settings: &BackendSettings,
    local_api_configured: bool,
) -> RuntimeSettings {
    RuntimeSettings {
        enhancements_enabled: settings.enhancements_enabled,
        codex_app_native_predictions: settings.codex_app_native_predictions,
        native_predictions_local_api_configured: local_api_configured,
    }
}

/// 任一原生模块补丁开启时才需要模块补丁通道。
pub(crate) fn native_modules_requested(settings: &BackendSettings) -> bool {
    settings.native_model_modules_requested()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn custom_managed_relay_can_use_predictions_with_native_login() {
        let url = crate::protocol_proxy::local_responses_proxy_base_url(
            crate::protocol_proxy::protocol_proxy_port(),
        );
        let config = format!(
            "model_provider = \"custom\"\n[model_providers.custom]\nwire_api = \"responses\"\nrequires_openai_auth = true\nbase_url = \"{url}\"\n",
        );
        assert!(local_api_configured(&config));
        assert!(!local_api_configured(&config.replace(&url, "https://example.com/v1")));
        assert!(!local_api_configured(&config.replace("\"custom\"", "\"openai\"")));
        assert!(!local_api_configured(&config.replace("responses", "chat")));
    }

    #[test]
    fn projection_contains_only_feature_flags() {
        let mut settings = BackendSettings::default();
        assert!(!settings.codex_app_native_predictions);
        assert!(!native_modules_requested(&settings));
        settings.codex_app_native_predictions = true;
        assert!(native_modules_requested(&settings));
        settings.enhancements_enabled = false;
        assert!(!native_modules_requested(&settings));
        settings.enhancements_enabled = true;
        assert_eq!(
            serde_json::to_value(runtime_settings_with_local_api(&settings, true)).unwrap(),
            json!({
                "enhancementsEnabled": true,
                "codexAppNativePredictions": true,
                "nativePredictionsLocalApiConfigured": true,
            })
        );
        settings.codex_app_native_predictions = false;
        settings.codex_app_native_fast_unlock = true;
        assert!(native_modules_requested(&settings));
    }
}
