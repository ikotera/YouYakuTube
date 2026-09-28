//! API認証情報をOSの秘密情報保管庫へ保存する抽象化。
//!
//! macOSではKeychain、WindowsではCredential Managerを`keyring` crateが選ぶ。
//! ブラウザーの`storage.local`へAPIキーを置かないことが目的である。

use keyring::{Entry, Error as KeyringError};
use thiserror::Error;

const SERVICE_NAME: &str = "com.youyakutube.credentials";

#[derive(Debug, Error)]
pub enum SecretStoreError {
    #[error("秘密情報保管庫を初期化できません: {0}")]
    Initialization(String),
    #[error("秘密情報を保存できません: {0}")]
    Write(String),
    #[error("秘密情報を読み出せません: {0}")]
    Read(String),
    #[error("秘密情報を削除できません: {0}")]
    Delete(String),
}

pub trait SecretStore: Send + Sync {
    fn set(&self, provider: &str, value: &str) -> Result<(), SecretStoreError>;
    fn get(&self, provider: &str) -> Result<Option<String>, SecretStoreError>;
    fn delete(&self, provider: &str) -> Result<(), SecretStoreError>;
}

#[derive(Default)]
pub struct OsSecretStore;

impl OsSecretStore {
    fn entry(provider: &str) -> Result<Entry, SecretStoreError> {
        Entry::new(SERVICE_NAME, provider)
            .map_err(|error| SecretStoreError::Initialization(error.to_string()))
    }
}

impl SecretStore for OsSecretStore {
    fn set(&self, provider: &str, value: &str) -> Result<(), SecretStoreError> {
        Self::entry(provider)?
            .set_password(value)
            .map_err(|error| SecretStoreError::Write(error.to_string()))
    }

    fn get(&self, provider: &str) -> Result<Option<String>, SecretStoreError> {
        match Self::entry(provider)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(KeyringError::NoEntry) => Ok(None),
            Err(error) => Err(SecretStoreError::Read(error.to_string())),
        }
    }

    fn delete(&self, provider: &str) -> Result<(), SecretStoreError> {
        match Self::entry(provider)?.delete_credential() {
            Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
            Err(error) => Err(SecretStoreError::Delete(error.to_string())),
        }
    }
}
