//! YouYakuTube のAIプロバイダーに依存しない中核型。
//!
//! WebExtensionやOS固有コードからGeminiなどの固有仕様を切り離すため、
//! 要約要求、応答、プロバイダー能力、統一エラーをこのcrateに集約する。

use std::{collections::BTreeMap, sync::Arc};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// 設定画面へ表示できる、AIプロバイダーの静的な能力情報。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDescriptor {
    pub id: String,
    pub display_name: String,
    pub default_model: String,
    pub credential_label: String,
}

/// 保存済み認証情報で照会した、要約に利用できるモデルの表示情報。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDescriptor {
    pub id: String,
    pub display_name: String,
    /// モデルが受け付けるエフォート（思考の深さ）の段階。空なら指定できない。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effort_levels: Vec<String>,
}

/// 要約前にモデルが行う思考（推論）の扱い。思考を持たないプロバイダーは無視する。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Reasoning {
    /// プロバイダー・モデルの既定に任せる（品質優先）。
    #[default]
    Default,
    /// 思考を止めて待ち時間を短くする（速度優先）。
    Off,
}

impl Reasoning {
    /// 拡張から届く設定値を解釈する。未知の値は既定として扱う。
    pub fn from_setting(value: Option<&str>) -> Self {
        match value {
            Some("off") => Self::Off,
            _ => Self::Default,
        }
    }
}

/// プロバイダーへ渡す共通要約要求。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SummaryRequest {
    pub model: String,
    pub prompt: String,
    pub transcript: String,
    pub reasoning: Reasoning,
    /// エフォートの段階（Claude: low〜max、Gemini: minimal〜high）。Noneはモデルの既定。
    pub effort: Option<String>,
}

/// 拡張から届いたエフォートを、許された段階だけに絞る。
pub fn allowed_effort(value: Option<&str>, allowed: &[&str]) -> Option<String> {
    value.filter(|level| allowed.contains(level)).map(str::to_string)
}

/// プロバイダーから返る共通要約応答。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SummaryResponse {
    pub text: String,
}

/// 各APIの異なる失敗を、拡張機能が一貫して扱える分類へ正規化する。
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ProviderError {
    #[error("認証情報が無効です: {0}")]
    Authentication(String),
    #[error("APIのレート上限に達しました: {0}")]
    RateLimit(String),
    #[error("AIプロバイダーとの通信に失敗しました: {0}")]
    Network(String),
    #[error("AIプロバイダーが不正な応答を返しました: {0}")]
    InvalidResponse(String),
    #[error("要約要求が不正です: {0}")]
    InvalidRequest(String),
    #[error("AIプロバイダーでエラーが発生しました: {0}")]
    Remote(String),
}

impl ProviderError {
    /// JavaScript側のエラー表示と再試行判断に使う安定した識別子。
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::Authentication(_) => "authentication",
            Self::RateLimit(_) => "rate-limit",
            Self::Network(_) => "network",
            Self::InvalidResponse(_) => "invalid-response",
            Self::InvalidRequest(_) => "invalid-request",
            Self::Remote(_) => "provider",
        }
    }
}

/// Gemini、将来のOpenAI互換APIなどが実装する最小インターフェース。
pub trait AiProvider: Send + Sync {
    fn descriptor(&self) -> ProviderDescriptor;

    /// モデル一覧は認証情報を使ってネイティブ側で照会し、秘密をJSへ渡さない。
    fn list_models(&self, _credential: &str) -> Result<Vec<ModelDescriptor>, ProviderError> {
        Err(ProviderError::InvalidRequest(
            "モデル一覧の照会に未対応です".into(),
        ))
    }

    /// `credential`はOSの秘密情報保管庫から読み出した直後の値だけを受け取る。
    /// 実装はログやエラー本文へ認証情報を含めてはならない。
    fn summarize(
        &self,
        request: &SummaryRequest,
        credential: &str,
    ) -> Result<SummaryResponse, ProviderError>;

    /// 生成途中の本文を`on_text`へ増分で渡しながら要約する。ストリーミングに
    /// 対応しないプロバイダーは既定実装のまま、完了後の結果だけを返す。
    fn summarize_stream(
        &self,
        request: &SummaryRequest,
        credential: &str,
        on_text: &mut dyn FnMut(&str),
    ) -> Result<SummaryResponse, ProviderError> {
        let _ = on_text;
        self.summarize(request, credential)
    }
}

/// プロバイダーIDから実装を選ぶ登録表。
///
/// 分岐をアプリ全体へ散らさず、この登録表へ実装を追加するだけで対応APIを増やす。
#[derive(Default)]
pub struct ProviderRegistry {
    providers: BTreeMap<String, Arc<dyn AiProvider>>,
}

impl ProviderRegistry {
    pub fn register<P: AiProvider + 'static>(&mut self, provider: P) {
        let descriptor = provider.descriptor();
        self.providers.insert(descriptor.id, Arc::new(provider));
    }

    pub fn descriptors(&self) -> Vec<ProviderDescriptor> {
        self.providers
            .values()
            .map(|provider| provider.descriptor())
            .collect()
    }

    pub fn get(&self, id: &str) -> Option<Arc<dyn AiProvider>> {
        self.providers.get(id).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct EchoProvider;

    impl AiProvider for EchoProvider {
        fn descriptor(&self) -> ProviderDescriptor {
            ProviderDescriptor {
                id: "echo".into(),
                display_name: "Echo".into(),
                default_model: "echo-1".into(),
                credential_label: "Token".into(),
            }
        }

        fn summarize(
            &self,
            request: &SummaryRequest,
            _credential: &str,
        ) -> Result<SummaryResponse, ProviderError> {
            Ok(SummaryResponse {
                text: request.transcript.clone(),
            })
        }
    }

    #[test]
    fn registry_selects_provider_without_provider_specific_branching() {
        let mut registry = ProviderRegistry::default();
        registry.register(EchoProvider);

        assert_eq!(registry.descriptors()[0].id, "echo");
        assert!(registry.get("echo").is_some());
        assert!(registry.get("missing").is_none());
    }
}
