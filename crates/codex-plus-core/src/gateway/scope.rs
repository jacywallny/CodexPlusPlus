//! Supplier ownership rules for the separate AGY and Codex pools.
//! The persisted provider list remains shared, while each Agent receives a filtered runtime view.
use super::store::{GatewayProvider, GatewaySettings};
use crate::settings::RelayProtocol;

impl GatewayProvider {
    /// Return the pool that owns this provider, when the source or protocol proves it.
    pub fn pool_owner(&self) -> Option<&'static str> {
        if self.source.starts_with("agy:login:") {
            return Some("agy");
        }
        match super::accounts::relay_account_kind(&self.relay).as_deref() {
            Some("sub:antigravity") => return Some("agy"),
            Some("chatgpt-api") => return Some("codex"),
            Some(_) => return None,
            None => {}
        }
        if crate::official_login::member_uses_official_login_transport(&self.relay)
            || self.source.starts_with("codex:")
        {
            return Some("codex");
        }
        if self.source.starts_with("agy:") || self.source == "preset:nanlab-agy" {
            return Some("agy");
        }
        if self.source.starts_with("claude:")
            || self.source.starts_with("grok:")
            || self.source.starts_with("opencode:")
            || self.source.starts_with("shared:")
            || self.source.starts_with("extension:")
            || self.source.starts_with("ccswitch:")
            || self.source.starts_with("claudemom:")
            || self.source.starts_with("magpie:")
        {
            return None;
        }
        match self.relay.protocol {
            // 历史无前缀 custom + GeminiNative 默认归 AGY 池；共享池新建的自定义 Gemini 显式写 shared: 前缀。
            RelayProtocol::GeminiNative => Some("agy"),
            RelayProtocol::Responses | RelayProtocol::ChatCompletions => Some("codex"),
            RelayProtocol::AnthropicMessages => None,
        }
    }

    pub fn available_to(&self, agent: &str) -> bool {
        if self.source.starts_with("agy:") {
            return agent == "agy";
        }
        match agent {
            "agy" => self.pool_owner() == Some("agy"),
            "codex" => self.pool_owner() != Some("agy"),
            _ => self.pool_owner() != Some("agy"),
        }
    }

    pub fn gateway_access(&self, agent: &str) -> bool {
        match self.pool_owner() {
            Some(owner) => owner == agent,
            None => agent != "agy",
        }
    }
}

impl GatewaySettings {
    /// Whether this Agent needs a provider-filtered runtime view in addition to its route groups.
    pub(crate) fn needs_provider_scope(&self, agent: &str) -> bool {
        self.providers.iter().any(|provider| !provider.available_to(agent))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::ToolId;
    use crate::settings::RelayProfile;

    fn provider(source: &str, protocol: RelayProtocol) -> GatewayProvider {
        GatewayProvider::new(RelayProfile { protocol, ..Default::default() }, source)
    }

    #[test]
    fn agy_and_codex_pool_ownership_is_deterministic() {
        let codex = provider("preset:openai", RelayProtocol::Responses);
        let agy = provider("agy:preset:openai", RelayProtocol::Responses);
        let native = provider("preset:nanlab-agy", RelayProtocol::GeminiNative);
        let legacy_gemini = provider("custom", RelayProtocol::GeminiNative);
        let shared_gemini = provider("shared:custom", RelayProtocol::GeminiNative);
        let ext_gemini = provider("extension:my-ext", RelayProtocol::GeminiNative);
        let imported_gemini = provider("magpie:p1", RelayProtocol::GeminiNative);
        assert_eq!(codex.pool_owner(), Some("codex"));
        assert_eq!(agy.pool_owner(), Some("agy"));
        assert_eq!(native.pool_owner(), Some("agy"));
        assert_eq!(legacy_gemini.pool_owner(), Some("agy"));
        assert_eq!(shared_gemini.pool_owner(), None);
        assert_eq!(ext_gemini.pool_owner(), None);
        assert_eq!(imported_gemini.pool_owner(), None);
        assert!(ext_gemini.available_to("codex"));
        assert!(!ext_gemini.available_to("agy"));
        assert!(imported_gemini.available_to("codex"));
        assert!(!imported_gemini.available_to("agy"));
        assert!(codex.available_to("codex"));
        assert!(!codex.available_to("agy"));
        assert!(agy.available_to("agy"));
        assert!(!agy.available_to("codex"));
        assert!(legacy_gemini.available_to("agy"));
        assert!(!legacy_gemini.available_to("codex"));
        assert!(shared_gemini.available_to("codex"));
        assert!(!shared_gemini.available_to("agy"));
        assert!(!native.gateway_access("codex"));
    }

    #[test]
    fn runtime_agent_scope_disables_providers_owned_by_another_pool() {
        let mut settings = GatewaySettings::default();
        let mut agy = provider("agy:preset:openai", RelayProtocol::Responses);
        agy.relay.id = "agy-openai".into();
        let mut codex = provider("preset:openai", RelayProtocol::Responses);
        codex.relay.id = "codex-openai".into();
        settings.providers = vec![agy, codex];

        let scoped = settings.for_agent(&ToolId::Codex);
        assert!(!scoped.provider("agy-openai").unwrap().enabled);
        assert!(scoped.provider("codex-openai").unwrap().enabled);
        assert!(settings.providers.iter().all(|provider| provider.enabled));

        let scoped = settings.for_agent(&ToolId::parse("agy"));
        assert!(scoped.provider("agy-openai").unwrap().enabled);
        assert!(!scoped.provider("codex-openai").unwrap().enabled);
    }
}
