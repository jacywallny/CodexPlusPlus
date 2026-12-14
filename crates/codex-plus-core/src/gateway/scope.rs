//! 供应商归属独立于可编辑的 poolExclude。只在运行时视图禁用，
//! 保留 ID 供限定模型名检查，不修改原供应商、绑定和模型组。
use super::store::{GatewayProvider, GatewaySettings};
use crate::{settings::RelayProtocol, tools::ToolId};
use std::borrow::Cow;

impl GatewayProvider {
    pub fn pool_owner(&self) -> Option<&'static str> {
        // 仅 AGY 目录中新建的独立登录使用此来源，同一服务在其他池的旧登录保持不变。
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
        if self.source.starts_with("claude:") || self.source.starts_with("grok:")
            || self.source.starts_with("opencode:") {
            return None;
        }
        match self.relay.protocol {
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
            _ => true,
        }
    }

    /// 在网关入口也对通用客户端执行独占限制，防止从其他 Agent 入口调用专属池。
    pub fn gateway_access(&self, agent: &str) -> bool {
        match self.pool_owner() {
            Some(owner) => owner == agent,
            None => agent != "agy",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::{apply::add_provider, store::GatewayStore};
    use crate::settings::RelayProfile;

    #[test]
    fn agy_catalog_keeps_each_protocol_in_its_own_pool() {
        let temp = tempfile::tempdir().unwrap();
        let store = GatewayStore::at(temp.path().join("gateway.json"));
        for (source, protocol) in [
            ("preset:openai", RelayProtocol::Responses),
            ("agy:preset:openai", RelayProtocol::Responses),
            ("agy:preset:anthropic", RelayProtocol::AnthropicMessages),
            ("agy:custom", RelayProtocol::ChatCompletions),
            ("preset:nanlab-agy", RelayProtocol::GeminiNative),
        ] {
            let relay = RelayProfile {
                name: "shared".into(),
                protocol,
                ..Default::default()
            };
            add_provider(&store, relay, source, None).unwrap();
        }
        let settings = store.load().unwrap();
        assert_eq!(settings.providers.len(), 5);
        assert_ne!(settings.providers[0].relay.id, settings.providers[1].relay.id);
        for (index, provider) in settings.providers.iter().enumerate() {
            let agy = index != 0;
            assert_eq!(provider.available_to("agy"), agy);
            assert_eq!(provider.gateway_access("codex"), !agy);
            assert!(!provider.gateway_access("claude"));
        }
        let scoped = settings.scoped_to(&ToolId::parse("agy"));
        assert_eq!(scoped.providers.iter().filter(|p| p.enabled).count(), 4);
        assert!(settings.providers.iter().all(|p| p.enabled));
    }

    #[test]
    fn agy_catalog_login_is_separate_from_existing_codex_login() {
        let temp = tempfile::tempdir().unwrap();
        let store = GatewayStore::at(temp.path().join("gateway.json"));
        let relay = RelayProfile {
            name: "private-identity".into(),
            auth_contents: r#"{"codex_plus_account":"chatgpt-api"}"#.into(),
            ..Default::default()
        };
        add_provider(&store, relay.clone(), "login:chatgpt-api", None).unwrap();
        let (settings, id) = add_provider(
            &store, relay, "agy:login:chatgpt-api", Some(&["codex".into()]),
        ).unwrap();
        assert!(!id.contains("private"));
        assert!(settings.bindings["codex"].pool_exclude.contains(&id));
        let old = &settings.providers[0];
        let new = &settings.providers[1];
        assert!(old.gateway_access("codex") && !old.gateway_access("agy"));
        assert!(new.gateway_access("agy") && !new.gateway_access("codex"));
        assert!(!new.available_to("claude"));
    }
}

impl GatewaySettings {
    pub fn into_request_scope(mut self, agent: &ToolId) -> Self {
        if !matches!(agent.as_str(), "codex" | "agy") {
            for provider in &mut self.providers {
                if !provider.gateway_access(agent.as_str()) {
                    provider.enabled = false;
                }
            }
        }
        self.into_agent_scope(agent)
    }

    pub fn scoped_to(&self, agent: &ToolId) -> Cow<'_, Self> {
        let id = agent.as_str();
        if !self.providers.iter().any(|p| p.enabled && !p.available_to(id)) {
            return Cow::Borrowed(self);
        }
        Cow::Owned(self.clone().into_agent_scope(agent))
    }

    pub fn into_agent_scope(mut self, agent: &ToolId) -> Self {
        let mut excluded = false;
        for provider in &mut self.providers {
            if !provider.available_to(agent.as_str()) {
                provider.enabled = false;
                excluded = true;
            }
        }
        // 对原配置中仅含另一个池的组保留 ID，阻止未知模型策略把它改发给默认模型。
        if excluded {
            let binding = super::store::AgentBinding::default();
            let empty: Vec<_> = self.groups.iter().enumerate()
                .filter(|(_, g)| !g.disabled && super::route::model_entry_members(&self, &binding, &g.model_id()).is_empty())
                .map(|(i, _)| i).collect();
            for index in empty {
                self.groups[index].disabled = true;
            }
        }
        self
    }
}
