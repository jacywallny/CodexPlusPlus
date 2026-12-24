//! AGY 原生官方账号独立保险库（`<state_dir>/agy-native-accounts.json`）。
//!
//! 严格与 `gateway.json`（网关订阅池 `sub:antigravity`）隔离：
//! - 仅用于原生模式下的多账号保存与一键切号；
//! - Windows 下使用当前用户 DPAPI（`CryptProtectData`）保护持久化 token；
//! - 对前端仅输出 32 位哈希 ID 与脱敏标签（`ab***c@domain`），不暴露原始邮箱与凭据。

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, bail, ensure};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::cred::{NativeCredential, atomic_write_text};

const VAULT_VERSION: u32 = 1;
const VAULT_FILE: &str = "agy-native-accounts.json";
const DPAPI_PREFIX: &str = "dpapi:v1:";
const DPAPI_ENTROPY: &[u8] = b"codex-plus-agy-native-vault-v1";

/// 账号来源标记。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountSource {
    OauthLogin,
}

/// 持久化在保险库中的单条记录（凭据字段加密保存）。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAccountRecord {
    credential: NativeCredential,
    source: AccountSource,
    added_at_ms: u64,
    #[serde(default)]
    last_used_at_ms: u64,
    #[serde(default)]
    auth_invalid: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auth_error_code: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VaultFile {
    version: u32,
    #[serde(default)]
    accounts: BTreeMap<String, StoredAccountRecord>,
}

impl Default for VaultFile {
    fn default() -> Self {
        Self {
            version: VAULT_VERSION,
            accounts: BTreeMap::new(),
        }
    }
}

/// 解密后的账号记录（仅后端内部使用）。
#[derive(Clone)]
pub struct VaultAccount {
    pub id: String,
    pub email: String,
    pub label: String,
    pub credential: NativeCredential,
    pub source: AccountSource,
    pub added_at_ms: u64,
    pub last_used_at_ms: u64,
    pub auth_invalid: bool,
    pub auth_error_code: Option<String>,
}

impl VaultAccount {
    pub fn missing_required_scopes(&self) -> bool {
        self.auth_error_code.as_deref() == Some("missing_scope")
            || (!self.credential.granted_scopes.is_empty()
                && !super::oauth::has_required_native_scopes(&self.credential.granted_scopes))
    }

    pub fn unavailable_reason(&self) -> &'static str {
        if self.missing_required_scopes() {
            "missingScope"
        } else if !self.available() {
            "invalidGrant"
        } else {
            ""
        }
    }

    pub fn available(&self) -> bool {
        !self.credential.refresh_token.trim().is_empty()
            && !self.auth_invalid
            && (self.credential.granted_scopes.is_empty()
                || super::oauth::has_required_native_scopes(&self.credential.granted_scopes))
    }
}

/// 凭据落盘保护器抽象（生产 Windows 走 DPAPI；测试可注入可逆桩）。
pub trait SecretProtector: Send + Sync {
    fn protect(&self, plaintext: &[u8]) -> anyhow::Result<String>;
    fn unprotect(&self, encoded: &str) -> anyhow::Result<Vec<u8>>;
}

pub struct DefaultSecretProtector;

impl SecretProtector for DefaultSecretProtector {
    fn protect(&self, plaintext: &[u8]) -> anyhow::Result<String> {
        #[cfg(windows)]
        {
            let encrypted = crate::windows_integration::dpapi_protect(plaintext, DPAPI_ENTROPY)?;
            Ok(format!(
                "{DPAPI_PREFIX}{}",
                base64::engine::general_purpose::STANDARD.encode(encrypted)
            ))
        }
        #[cfg(not(windows))]
        anyhow::bail!("原生账号需要 Windows 用户加密")
    }

    fn unprotect(&self, encoded: &str) -> anyhow::Result<Vec<u8>> {
        #[cfg(windows)]
        if let Some(b64) = encoded.strip_prefix(DPAPI_PREFIX) {
            let cipher = base64::engine::general_purpose::STANDARD
                .decode(b64.trim())
                .context("保险库密文 base64 无效")?;
            return crate::windows_integration::dpapi_unprotect(&cipher, DPAPI_ENTROPY);
        }

        bail!("不支持的 AGY 原生凭据封装格式")
    }
}

pub fn normalize_email(email: &str) -> String {
    email.trim().to_ascii_lowercase()
}

pub fn is_valid_email(email: &str) -> bool {
    let normalized = normalize_email(email);
    if normalized.is_empty() || normalized.len() >= 90 || normalized.chars().any(char::is_control) {
        return false;
    }
    let Some((local, domain)) = normalized.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && !local.chars().any(char::is_whitespace)
        && !domain.contains('@')
        && domain
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

/// 稳定的 32 位十六进制不透明账号 ID（兼容既有的 `agy-native-v1/` 命名空间）。
pub fn account_id(email: &str) -> String {
    let digest = Sha256::digest(format!("agy-native-v1/{}", normalize_email(email)).as_bytes());
    let hex = format!("{digest:x}");
    hex[..32].to_string()
}

/// 脱敏展示标签（固定包含 `***`，绝不返回完整邮箱）。
pub fn mask_email(email: &str) -> String {
    let normalized = normalize_email(email);
    let Some((local, domain)) = normalized.split_once('@') else {
        return "***".to_string();
    };
    let chars: Vec<char> = local.chars().collect();
    let head: String = chars.iter().take(2).collect();
    let tail: String = chars.last().copied().map(String::from).unwrap_or_default();
    let masked = format!("{head}***{tail}@{domain}");
    if masked.len() <= 96 {
        masked
    } else {
        format!("{head}***@{domain}")
            .chars()
            .take(96)
            .collect()
    }
}

/// 独立的原生账号保险库读写器。
pub struct NativeAccountVault {
    path: PathBuf,
    protector: Box<dyn SecretProtector>,
}

impl NativeAccountVault {
    pub fn default_path() -> PathBuf {
        crate::paths::default_app_state_dir().join(VAULT_FILE)
    }

    pub fn from_apply_context(ctx: &crate::gateway::apply::ApplyContext) -> Self {
        let path = ctx
            .backup_root
            .parent()
            .map(|dir| dir.join(VAULT_FILE))
            .unwrap_or_else(Self::default_path);
        Self::new(path, Box::new(DefaultSecretProtector))
    }

    pub fn new(path: PathBuf, protector: Box<dyn SecretProtector>) -> Self {
        Self { path, protector }
    }


    fn load_raw(&self) -> anyhow::Result<VaultFile> {
        if !self.path.try_exists()? {
            return Ok(VaultFile::default());
        }
        ensure!(!self.path.is_symlink(), "AGY 原生账号保险库路径为符号链接");
        let raw = fs::read_to_string(&self.path).context("读取 AGY 原生账号保险库失败")?;
        let bytes = self.protector.unprotect(raw.trim())?;
        let vault: VaultFile = serde_json::from_slice(&bytes).context("无法解析原生账号库")?;
        ensure!(vault.version == VAULT_VERSION, "当前版本无法读取此账号库");
        Ok(vault)
    }

    fn save_raw(&self, vault: &VaultFile) -> anyhow::Result<()> {
        let json = self.protector.protect(&serde_json::to_vec(vault)?)?;
        atomic_write_text(&self.path, &json)
    }

    pub fn list(&self) -> anyhow::Result<Vec<VaultAccount>> {
        let vault = self.load_raw()?;
        let mut out = Vec::new();
        for (email_key, rec) in vault.accounts {
            let email = normalize_email(&email_key);
            if !is_valid_email(&email) {
                continue;
            }
            out.push(VaultAccount {
                id: account_id(&email),
                label: mask_email(&email),
                email,
                credential: rec.credential,
                source: rec.source,
                added_at_ms: rec.added_at_ms,
                last_used_at_ms: rec.last_used_at_ms,
                auth_invalid: rec.auth_invalid,
                auth_error_code: rec.auth_error_code,
            });
        }
        out.sort_by(|a, b| {
            b.last_used_at_ms
                .cmp(&a.last_used_at_ms)
                .then_with(|| a.added_at_ms.cmp(&b.added_at_ms))
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(out)
    }

    pub fn find_by_id(&self, id: &str) -> anyhow::Result<Option<VaultAccount>> {
        Ok(self.list()?.into_iter().find(|a| a.id == id))
    }

    pub fn upsert(
        &self,
        email: &str,
        credential: &NativeCredential,
        source: AccountSource,
        now_ms: u64,
    ) -> anyhow::Result<VaultAccount> {
        let normalized = normalize_email(email);
        ensure!(is_valid_email(&normalized), "Google 账号邮箱格式无效");
        ensure!(
            !credential.refresh_token.trim().is_empty(),
            "缺少 refresh token，请重新登录并同意授权"
        );
        let mut vault = self.load_raw()?;
        let existing = vault.accounts.get(&normalized);
        let mut credential = credential.clone();
        if let Some(previous) = existing {
            credential.metadata.inherit(&previous.credential.metadata);
        }
        let added_at_ms = existing.map(|e| e.added_at_ms).unwrap_or(now_ms);
        let last_used_at_ms = existing.map(|e| e.last_used_at_ms).unwrap_or(0);
        vault.accounts.insert(
            normalized.clone(),
            StoredAccountRecord {
                credential: credential.clone(),
                source: source.clone(),
                added_at_ms,
                last_used_at_ms,
                auth_invalid: false,
                auth_error_code: None,
            },
        );
        self.save_raw(&vault)?;
        Ok(VaultAccount {
            id: account_id(&normalized),
            label: mask_email(&normalized),
            email: normalized,
            credential: credential.clone(),
            source,
            added_at_ms,
            last_used_at_ms,
            auth_invalid: false,
            auth_error_code: None,
        })
    }

    pub fn mark_used(&self, email: &str, now_ms: u64) -> anyhow::Result<()> {
        let normalized = normalize_email(email);
        let mut vault = self.load_raw()?;
        if let Some(rec) = vault.accounts.get_mut(&normalized) {
            rec.last_used_at_ms = now_ms;
            self.save_raw(&vault)?;
        }
        Ok(())
    }

    pub fn mark_auth_invalid(&self, email: &str, code: &str) -> anyhow::Result<()> {
        let normalized = normalize_email(email);
        let mut vault = self.load_raw()?;
        if let Some(rec) = vault.accounts.get_mut(&normalized) {
            rec.auth_invalid = true;
            rec.auth_error_code = Some(code.to_string());
            self.save_raw(&vault)?;
        }
        Ok(())
    }

    pub fn remove_by_id(&self, id: &str) -> anyhow::Result<bool> {
        let mut vault = self.load_raw()?;
        let target_key = vault
            .accounts
            .keys()
            .find(|email| account_id(email) == id)
            .cloned();
        let Some(key) = target_key else {
            return Ok(false);
        };
        vault.accounts.remove(&key);
        self.save_raw(&vault)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestProtector;
    impl SecretProtector for TestProtector {
        fn protect(&self, plaintext: &[u8]) -> anyhow::Result<String> {
            Ok(format!(
                "test:v1:{}",
                base64::engine::general_purpose::STANDARD.encode(plaintext)
            ))
        }
        fn unprotect(&self, encoded: &str) -> anyhow::Result<Vec<u8>> {
            let b64 = encoded.strip_prefix("test:v1:").context("bad prefix")?;
            Ok(base64::engine::general_purpose::STANDARD.decode(b64)?)
        }
    }

    #[test]
    fn mask_and_id_never_leak_raw_email() {
        let email = "Alice.Smith@Example.COM";
        let id = account_id(email);
        assert_eq!(id.len(), 32);
        assert!(id.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(id, account_id("alice.smith@example.com"));
        let label = mask_email(email);
        assert_eq!(label, "al***h@example.com");
        assert!(label.contains("***"));
        assert!(!label.contains("alice.smith"));
    }

    #[test]
    fn vault_round_trip_mark_invalid_and_remove_without_touching_gateway() {
        let tmp = tempfile::tempdir().unwrap();
        let vault_path = tmp.path().join(VAULT_FILE);
        let vault = NativeAccountVault::new(vault_path.clone(), Box::new(TestProtector));
        let cred = NativeCredential {
            access_token: "ya29.secret-access".into(),
            refresh_token: "1//secret-refresh".into(),
            expires_at_ms: 1_900_000_000_000,
            id_token: None,
            granted_scopes: Vec::new(),
            metadata: Default::default(),
        };
        let saved = vault
            .upsert("alice@example.invalid", &cred, AccountSource::OauthLogin, 100)
            .unwrap();
        // 落盘文件不得明文出现 refresh_token
        let on_disk = fs::read_to_string(&vault_path).unwrap();
        assert!(!on_disk.contains("alice@example.invalid"));
        assert!(!on_disk.contains("1//secret-refresh"));
        assert!(!on_disk.contains("ya29.secret-access"));
        assert!(!tmp.path().join("gateway.json").exists());

        assert!(saved.available());
        vault.mark_auth_invalid("alice@example.invalid", "invalid_grant").unwrap();
        let reloaded = vault.find_by_id(&saved.id).unwrap().unwrap();
        assert!(!reloaded.available());
        assert!(reloaded.auth_invalid);

        // 重新授权清除 auth_invalid
        vault
            .upsert("alice@example.invalid", &cred, AccountSource::OauthLogin, 200)
            .unwrap();
        let fixed = vault.find_by_id(&saved.id).unwrap().unwrap();
        assert!(fixed.available());
        assert!(!fixed.auth_invalid);

        assert!(vault.remove_by_id(&saved.id).unwrap());
        assert!(vault.list().unwrap().is_empty());
    }
}
