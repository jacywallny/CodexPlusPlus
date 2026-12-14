//! 供应商归属独立于可编辑的 poolExclude。只在运行时视图禁用，
//! 保留 ID 供限定模型名检查，不修改原供应商、绑定和模型组。
use super::store::{GatewayProvider, GatewaySettings};
use crate::{settings::RelayProtocol, tools::ToolId};
use std::borrow::Cow;
use std::collections::BTreeMap;
use super::store::{AutoGroupSettings, GatewayGroup, GatewayStore, GroupMode};

/// 同一组名在各 Agent 中仍可沿用旧的 group/<id>，不改写旧版共用配置。
#[derive(Debug, Clone, PartialEq, Default, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentRoutes {
    pub groups: Vec<GatewayGroup>,
    pub removed: Vec<String>,
    pub auto_groups: BTreeMap<String, AutoGroupSettings>,
    pub auto_models: Option<bool>,
    pub revisions: BTreeMap<String, String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl GatewayStore {
    pub fn for_routes(mut self, agent: Option<ToolId>) -> Self {
        self.route_agent = agent;
        self
    }

    // 同一个发布锁内完成读取、应用旧配置、保存当前 Agent 的差异。
    // 供应商和绑定不能通过这一入口写回，避免把视图里的临时禁用落盘。
    pub fn update_routes<T>(
        &self,
        edit: impl FnOnce(&mut GatewaySettings) -> anyhow::Result<T>,
    ) -> anyhow::Result<(GatewaySettings, T)> {
        let Some(agent) = &self.route_agent else { return self.update(edit) };
        anyhow::ensure!(matches!(agent, ToolId::Codex | ToolId::Claude | ToolId::Grok)
            || super::agents::is_generic(agent), "无效的路由 Agent");
        self.update(|gateway| {
            let mut view = gateway.clone().with_routes(agent);
            let value = edit(&mut view)?;
            let mut next = gateway.agent_routes.get(agent.as_str()).cloned().unwrap_or_default();
            let previous = gateway.clone().with_routes(agent);
            next.auto_models = (view.auto_models != gateway.auto_models).then_some(view.auto_models);
            next.removed = gateway.groups.iter().filter(|g| view.group(&g.id).is_none())
                .map(|g| g.id.clone()).collect();
            next.revisions.retain(|id, _| view.group(id).is_some());
            for group in &view.groups {
                if previous.group(&group.id).is_none_or(|old| {
                    group.mode == GroupMode::InOrder && old.mode != GroupMode::InOrder
                }) {
                    next.revisions.insert(group.id.clone(), uuid::Uuid::new_v4().to_string());
                }
            }
            next.groups = view.groups.into_iter()
                .filter(|g| gateway.group(&g.id) != Some(g)).collect();
            // 空设置表示显式恢复默认，不能重新继承旧版已经自定义过的自动组。
            next.auto_groups.clear();
            for key in gateway.auto_groups.keys() {
                if !view.auto_groups.contains_key(key) {
                    next.auto_groups.entry(key.clone()).or_default();
                }
            }
            next.auto_groups.extend(view.auto_groups.into_iter()
                .filter(|(key, v)| gateway.auto_groups.get(key) != Some(v)));
            if next == AgentRoutes::default() {
                gateway.agent_routes.remove(agent.as_str());
            } else {
                gateway.agent_routes.insert(agent.as_str().to_string(), next);
            }
            Ok(value)
        })
    }
}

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
    fn agent_routes_roundtrip_without_changing_shared_defaults() {
        use super::super::apply;
        use super::super::store::GroupMember;
        let temp = tempfile::tempdir().unwrap();
        let store = GatewayStore::at(temp.path().join("gateway.json"));
        let agy = ToolId::parse("agy");
        let agy_store = store.clone().for_routes(Some(agy.clone()));
        let codex_store = store.clone().for_routes(Some(ToolId::Codex));
        let input = apply::GroupInput {
            name: "legacy".into(),
            members: vec![GroupMember { model: "shared".into(), weight: 1, disabled: false }],
            ..Default::default()
        };
        let (_, id) = apply::save_group(&store, &input).unwrap();
        let original = AutoGroupSettings { mode: GroupMode::Fast, ..Default::default() };
        apply::save_auto_group(&store, "shared", original.clone()).unwrap();
        apply::set_group_enabled(&agy_store, &id, false).unwrap();
        apply::set_auto_group_enabled(&agy_store, "shared", false).unwrap();
        agy_store.update_routes(|view| { view.auto_models = false; Ok(()) }).unwrap();
        let next = apply::GroupInput { name: "private".into(), ..input };
        let (_, private) = apply::save_group(&agy_store, &next).unwrap();
        apply::save_auto_group(&codex_store, "shared", Default::default()).unwrap();
        let raw = store.load().unwrap();
        assert_eq!(raw.groups.len(), 1);
        assert_eq!(raw.auto_groups["shared"], original);
        let a = raw.clone().with_routes(&agy);
        let c = raw.clone().with_routes(&ToolId::Codex);
        assert!(a.group(&id).unwrap().disabled && !c.group(&id).unwrap().disabled);
        assert!(a.group(&private).is_some() && c.group(&private).is_none());
        assert!(!a.auto_models && c.auto_models);
        assert!(a.auto_groups["shared"].hidden && !c.auto_groups.contains_key("shared"));
        apply::delete_group(&agy_store, &id).unwrap();
        let raw = store.load().unwrap();
        assert!(raw.clone().with_routes(&agy).group(&id).is_none());
        assert!(raw.with_routes(&ToolId::Codex).group(&id).is_some());
    }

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
    /// 先应用当前 Agent 的手动组与自动组设置，之后再按池过滤实际供应商。
    pub fn with_routes(mut self, agent: &ToolId) -> Self {
        let id = agent.as_str();
        if self.route_scope == id { return self; }
        if let Some(routes) = self.agent_routes.get(id) {
            self.groups.retain(|g| !routes.removed.contains(&g.id));
            for group in &routes.groups {
                match self.groups.iter_mut().find(|g| g.id == group.id) {
                    Some(existing) => *existing = group.clone(),
                    None => self.groups.push(group.clone()),
                }
            }
            self.auto_models = routes.auto_models.unwrap_or(self.auto_models);
            for (name, settings) in &routes.auto_groups {
                if settings == &AutoGroupSettings::default() {
                    self.auto_groups.remove(name);
                } else {
                    self.auto_groups.insert(name.clone(), settings.clone());
                }
            }
            self.group_sticky_revisions.extend(routes.revisions.clone());
        }
        self
    }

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
        if self.route_scope == id || (self.agent_routes.is_empty() && self.groups.is_empty()
            && self.auto_groups.is_empty() && !self.providers.iter().any(|p| p.enabled && !p.available_to(id))) {
            return Cow::Borrowed(self);
        }
        Cow::Owned(self.clone().into_agent_scope(agent))
    }

    pub fn into_agent_scope(mut self, agent: &ToolId) -> Self {
        self = self.with_routes(agent);
        self.route_scope = agent.as_str().to_string();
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
