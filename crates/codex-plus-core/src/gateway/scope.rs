//! 供应商归属独立于可编辑的 poolExclude。只在运行时视图禁用，
//! 保留 ID 供限定模型名检查，不修改原供应商、绑定和模型组。
use super::store::{GatewayProvider, GatewaySettings};
use crate::{settings::RelayProtocol, tools::ToolId};
use std::borrow::Cow;

impl GatewayProvider {
    pub fn pool_owner(&self) -> Option<&'static str> {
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
