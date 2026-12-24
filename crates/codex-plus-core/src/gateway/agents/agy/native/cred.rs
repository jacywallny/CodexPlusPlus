//! 仅在用户明确确认切换后更新 AGY 的 Windows 登录项。回滚快照只在内存保存。
//! 参考 Context Viewer Prism 0.9.5，许可见 tools/agy-native/PRISM-LICENSE。
use std::fs;
use std::io::Write;
use std::path::Path;

use anyhow::{Context, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::gateway::subscriptions::oauth;

#[derive(Debug, Copy, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Slot {
    // 旧的独立保险库只支持一个已知的 Classic OAuth 客户端。
    #[default]
    Classic,
    Unified,
}

impl Slot {
    pub(super) fn label(self) -> &'static str {
        match self { Self::Classic => "Classic", Self::Unified => "Unified" }
    }
    pub(super) fn other(self) -> Self {
        match self { Self::Classic => Self::Unified, Self::Unified => Self::Classic }
    }
    pub(super) fn names(self) -> (&'static str, &'static str) {
        match self {
            Self::Classic => ("gemini:antigravity", "antigravity"),
            Self::Unified => ("gemini:antigravity-unified", "antigravity-unified"),
        }
    }
    pub(super) fn scoped_names(self, scope: &str) -> (String, String) {
        let (_, base) = self.names();
        let user = format!("{base}-{scope}");
        (format!("gemini:{user}"), user)
    }
}

fn valid_writer(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

fn valid_method(value: &str) -> bool {
    (1..=64).contains(&value.len()) &&
        value.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

/// 仅保存同一账号、同一授权类型的格式元数据。不得从另一个账号继承。
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct Metadata {
    pub slot: Slot,
    pub writer_id: String,
    pub auth_method: String,
}

impl Metadata {
    pub fn inherit(&mut self, previous: &Self) {
        if self.slot != previous.slot { return; }
        if !valid_method(self.auth_method.trim()) && valid_method(previous.auth_method.trim()) {
            self.auth_method = previous.auth_method.trim().to_owned();
        }
        if self.slot == Slot::Unified && !valid_writer(self.writer_id.trim())
            && valid_writer(previous.writer_id.trim()) {
            self.writer_id = previous.writer_id.trim().to_owned();
        }
    }

    pub fn normalize(&mut self) {
        self.auth_method = self.auth_method.trim().to_owned();
        if !valid_method(&self.auth_method) { self.auth_method = "consumer".into(); }
        self.writer_id = self.writer_id.trim().to_owned();
        if self.slot == Slot::Classic {
            self.writer_id.clear();
        } else if !valid_writer(&self.writer_id) {
            // 独立的 32 字节随机摘要，base64url 无填充。
            use sha2::{Digest, Sha256};
            use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
            self.writer_id = URL_SAFE_NO_PAD.encode(Sha256::digest(
                crate::gateway::subscriptions::b_shared::random_bytes(48)));
        }
    }
}

pub(super) fn payload_email(value: &Value) -> Option<String> {
    let email = value.get("id_token_email").and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
    let claim = value.get("id_token").and_then(Value::as_str).and_then(jwt_email);
    if email.is_some() && claim.is_some() && claim != email { return None; }
    email.or(claim)
}

pub const MAX_WIN_CRED_BYTES: usize = 2560;

/// AGY 桌面原生登录凭据（仅在后端内部传递，绝不序列化到前端或日志）。
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeCredential {
    pub access_token: String,
    pub refresh_token: String,
    /// access token 过期时间（毫秒时间戳）。
    pub expires_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_token: Option<String>,
    /// 已核实的 Google OAuth 权限范围（空列表表示旧版保险库记录尚未核实）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub granted_scopes: Vec<String>,
    #[serde(default)]
    pub(super) metadata: Metadata,
}

/// 抽象系统凭据存储，便于单元测试与隔离验证注入，而不触碰真实用户 Windows 凭据管理器。
pub trait SystemCredentialStore: Send + Sync {
    fn selection(&self) -> anyhow::Result<super::slots::Selection>;
    fn read_system_raw(&self, slot: Slot) -> anyhow::Result<Option<String>>;
    fn write_system_raw(&self, slot: Slot, payload: &str) -> anyhow::Result<()>;
    fn delete_system(&self, slot: Slot) -> anyhow::Result<()>;
    fn read_scoped_raw(&self, _slot: Slot, _scope: &str) -> anyhow::Result<Option<String>> {
        Ok(None)
    }
    fn write_scoped_raw(&self, _slot: Slot, _scope: &str, _payload: &str) -> anyhow::Result<()> {
        Ok(())
    }
    fn delete_scoped(&self, _slot: Slot, _scope: &str) -> anyhow::Result<()> {
        Ok(())
    }
}

pub struct DefaultSystemCredentialStore<'a>(pub &'a Path);

impl SystemCredentialStore for DefaultSystemCredentialStore<'_> {
    fn selection(&self) -> anyhow::Result<super::slots::Selection> {
        let profile = std::env::var_os("APPDATA").context("未找到 AGY 应用目录")?;
        super::slots::Selection::read(self.0, &Path::new(&profile).join("Antigravity"),
            super::super::desktop::installed_version().as_deref())
    }
    fn read_system_raw(&self, slot: Slot) -> anyhow::Result<Option<String>> {
        #[cfg(windows)]
        {
            let Some(bytes) = crate::windows_integration::read_generic_credential(slot.names().0)? else {
                return Ok(None);
            };
            let text = String::from_utf8(bytes)
                .context("Windows 凭据管理器中的 AGY 凭据不是有效 UTF-8")?;
            Ok(Some(text))
        }
        #[cfg(not(windows))]
        {
            Ok(None)
        }
    }

    fn write_system_raw(&self, slot: Slot, payload: &str) -> anyhow::Result<()> {
        #[cfg(windows)]
        {
            crate::windows_integration::write_generic_credential(
                slot.names().0,
                slot.names().1,
                payload.as_bytes(),
            )
        }
        #[cfg(not(windows))]
        {
            let _ = payload;
            bail!("当前仅支持在 Windows 上写入 AGY 原生桌面凭据")
        }
    }

    fn delete_system(&self, slot: Slot) -> anyhow::Result<()> {
        #[cfg(windows)]
        {
            crate::windows_integration::delete_generic_credential(slot.names().0)
        }
        #[cfg(not(windows))]
        {
            bail!("当前仅支持在 Windows 上恢复 AGY 原生桌面凭据")
        }
    }

    fn read_scoped_raw(&self, slot: Slot, scope: &str) -> anyhow::Result<Option<String>> {
        #[cfg(windows)]
        {
            let (target, _) = slot.scoped_names(scope);
            let Some(bytes) = crate::windows_integration::read_generic_credential(&target)? else {
                return Ok(None);
            };
            let text = String::from_utf8(bytes)
                .context("Windows 凭据管理器中的 AGY 作用域凭据不是有效 UTF-8")?;
            Ok(Some(text))
        }
        #[cfg(not(windows))]
        {
            let _ = (slot, scope);
            Ok(None)
        }
    }

    fn write_scoped_raw(&self, slot: Slot, scope: &str, payload: &str) -> anyhow::Result<()> {
        #[cfg(windows)]
        {
            let (target, user) = slot.scoped_names(scope);
            crate::windows_integration::write_generic_credential(&target, &user, payload.as_bytes())
        }
        #[cfg(not(windows))]
        {
            let _ = (slot, scope, payload);
            bail!("当前仅支持在 Windows 上写入 AGY 原生桌面凭据")
        }
    }

    fn delete_scoped(&self, slot: Slot, scope: &str) -> anyhow::Result<()> {
        #[cfg(windows)]
        {
            let (target, _) = slot.scoped_names(scope);
            crate::windows_integration::delete_generic_credential(&target)
        }
        #[cfg(not(windows))]
        {
            let _ = (slot, scope);
            bail!("当前仅支持在 Windows 上恢复 AGY 原生桌面凭据")
        }
    }

}

/// 将毫秒时间戳格式化为 RFC3339 UTC 字符串（例如 `2026-12-14T12:34:56.000Z`），匹配 AGY `expiry` 字段。
pub fn format_expiry_rfc3339(expires_at_ms: u64) -> anyhow::Result<String> {
    let nanos = i128::from(expires_at_ms)
        .checked_mul(1_000_000)
        .context("过期时间超出范围")?;
    let dt = time::OffsetDateTime::from_unix_timestamp_nanos(nanos)
        .context("过期时间戳无效")?;
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        dt.year(),
        u8::from(dt.month()),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        dt.millisecond()
    ))
}

/// 提取 JWT 中的邮箱（不验签，仅用于本地自检防止把旧账号 `id_token` 混入新凭据）。
pub fn jwt_email(token: &str) -> Option<String> {
    oauth::jwt_claims(token)
        .get("email")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

/// 构造写入 Windows Credential Manager 的 JSON 载荷，严格遵循 AGY 2.40 格式与 2560 字节上限。
pub fn encode_desktop_payload(
    credential: &NativeCredential,
    expected_email: &str,
    now_ms: u64,
) -> anyhow::Result<String> {
    ensure!(
        !credential.access_token.trim().is_empty()
            && !credential.refresh_token.trim().is_empty()
            && credential.expires_at_ms > now_ms,
        "目标账号凭据缺失或已过期，请重新发起切号"
    );
    let expiry = format_expiry_rfc3339(credential.expires_at_ms)?;
    let mut token_obj = Map::new();
    token_obj.insert("access_token".into(), Value::String(credential.access_token.clone()));
    token_obj.insert("token_type".into(), Value::String("Bearer".into()));
    token_obj.insert("refresh_token".into(), Value::String(credential.refresh_token.clone()));
    token_obj.insert("expiry".into(), Value::String(expiry));

    let mut payload = Map::new();
    payload.insert("token".into(), Value::Object(token_obj));
    let mut metadata = credential.metadata.clone();
    metadata.normalize();
    payload.insert("auth_method".into(), Value::String(metadata.auth_method));
    if metadata.slot == Slot::Unified {
        payload.insert("unified".into(), Value::Bool(true));
        payload.insert("writer_id".into(), Value::String(metadata.writer_id));
    }

    let target_email = expected_email.trim().to_ascii_lowercase();
    payload.insert("id_token_email".into(), Value::String(target_email.clone()));
    if let Some(id_token) = credential.id_token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        // 仅当 id_token 归属明确匹配目标邮箱时才携带，避免身份混淆。
        let matches = jwt_email(id_token).is_some_and(|claim| claim == target_email);
        if matches {
            payload.insert("id_token".into(), Value::String(id_token.to_string()));
        }
    }

    let mut encoded = serde_json::to_string(&Value::Object(payload.clone()))?;
    if encoded.len() > 2500 && payload.remove("id_token").is_some() {
        encoded = serde_json::to_string(&Value::Object(payload))?;
    }
    ensure!(
        encoded.len() <= MAX_WIN_CRED_BYTES,
        "目标账号凭据超出 Windows 凭据管理器容量上限（2560 字节）"
    );
    Ok(encoded)
}

// 只恢复自己刚写入的内容，不能覆盖用户在另一窗口完成的新登录。
pub(super) fn replace_checked(
    store: &dyn SystemCredentialStore,
    slot: Slot,
    expected: Option<&str>,
    new: Option<&str>,
) -> anyhow::Result<()> {
    ensure!(store.read_system_raw(slot)?.as_deref() == expected, "AGY 登录已变化，未覆盖当前登录");
    match new {
        Some(raw) => store.write_system_raw(slot, raw)?,
        None => store.delete_system(slot)?,
    }
    ensure!(store.read_system_raw(slot)?.as_deref() == new, "AGY 登录写入后核对失败");
    Ok(())
}

pub(super) fn replace_scoped_checked(
    store: &dyn SystemCredentialStore,
    slot: Slot,
    scope: &str,
    expected: Option<&str>,
    new: Option<&str>,
) -> anyhow::Result<()> {
    ensure!(
        store.read_scoped_raw(slot, scope)?.as_deref() == expected,
        "AGY 作用域登录已变化，未覆盖当前登录"
    );
    match new {
        Some(raw) => store.write_scoped_raw(slot, scope, raw)?,
        None => store.delete_scoped(slot, scope)?,
    }
    ensure!(
        store.read_scoped_raw(slot, scope)?.as_deref() == new,
        "AGY 作用域登录写入后核对失败"
    );
    Ok(())
}

pub(super) fn atomic_write_text(path: &Path, text: &str) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
        ensure!(
            fs::metadata(parent).is_ok_and(|m| m.is_dir()) && fs::canonicalize(parent).is_ok(),
            "目标目录无效或为悬空链接，已拒绝写入"
        );
    }
    ensure!(!path.is_symlink(), "目标文件为符号链接，已拒绝写入");
    let tmp = path.with_file_name(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("agy-native"),
        uuid::Uuid::new_v4().simple()
    ));
    let write_res = (|| -> anyhow::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample_cred(id_token: Option<String>) -> NativeCredential {
        NativeCredential {
            access_token: "ya29.test-access-token".into(),
            refresh_token: "1//test-refresh-token".into(),
            expires_at_ms: 1_800_000_000_000,
            id_token,
            granted_scopes: Vec::new(),
            metadata: Metadata::default(),
        }
    }

    #[test]
    fn agy_native_unified_long_payload_preserves_fields_and_classic_is_independent() {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        let email = "alice@example.invalid";
        let claims = URL_SAFE_NO_PAD.encode(serde_json::json!({"email":email,"padding":"p".repeat(2400)}).to_string());
        let jwt = format!("e30.{claims}.sig");
        assert_eq!(jwt_email(&jwt).as_deref(), Some(email));
        let mut c = sample_cred(Some(jwt));
        let writer = "a-_".to_string() + &"b".repeat(40);
        c.metadata = Metadata { slot: Slot::Unified, writer_id: writer.clone(), auth_method: "test.method-1".into() };
        let encode = |c: &NativeCredential| -> Value {
            serde_json::from_str(&encode_desktop_payload(c, email, 1_700_000_000_000).unwrap()).unwrap()
        };
        let v = encode(&c);
        assert_eq!(v["unified"], true);
        assert_eq!(v["writer_id"], writer);
        assert_eq!(v["id_token_email"], email);
        assert_eq!(v["auth_method"], "test.method-1");
        assert!(v.get("id_token").is_none());
        c.metadata.writer_id = "bad/id".into();
        c.metadata.auth_method = "bad method".into();
        let fresh = encode(&c);
        assert_eq!(fresh["auth_method"], "consumer");
        let generated = fresh["writer_id"].as_str().unwrap();
        assert!(valid_writer(generated));
        assert_eq!(URL_SAFE_NO_PAD.decode(generated).unwrap().len(), 32);
        c.metadata.slot = Slot::Classic;
        let classic = encode(&c);
        assert!(classic.get("unified").is_none() && classic.get("writer_id").is_none());
        assert_eq!(Slot::Classic.names().0, "gemini:antigravity");
        assert_eq!(Slot::Unified.names().0, "gemini:antigravity-unified");
    }

    #[test]
    fn encode_drops_oversized_id_token_and_rejects_oversized_core_payload() {
        let huge_id = "x".repeat(2600);
        let encoded = encode_desktop_payload(
            &sample_cred(Some(huge_id)),
            "alice@example.invalid",
            1_700_000_000_000,
        )
        .unwrap();
        assert!(encoded.len() <= MAX_WIN_CRED_BYTES);
        let parsed: Value = serde_json::from_str(&encoded).unwrap();
        assert!(parsed.get("id_token").is_none());
        assert_eq!(parsed["auth_method"], "consumer");
        assert_eq!(parsed["token"]["token_type"], "Bearer");

        let mut too_big = sample_cred(None);
        too_big.access_token = "a".repeat(2600);
        assert!(encode_desktop_payload(&too_big, "alice@example.invalid", 1_700_000_000_000).is_err());
    }

    #[test]
    fn encode_strips_id_token_when_jwt_email_mismatches() {
        use base64::Engine;
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(r#"{"alg":"none"}"#);
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(r#"{"email":"other@example.invalid"}"#);
        let fake_jwt = format!("{header}.{payload}.sig");
        let encoded = encode_desktop_payload(
            &sample_cred(Some(fake_jwt)),
            "alice@example.invalid",
            1_700_000_000_000,
        )
        .unwrap();
        let parsed: Value = serde_json::from_str(&encoded).unwrap();
        assert!(parsed.get("id_token").is_none());
    }

}
