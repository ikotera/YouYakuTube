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

/// チャットの発言者。それ以外の値は拡張から届いても捨てる。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatRole {
    User,
    Assistant,
}

impl ChatRole {
    pub fn from_wire(value: &str) -> Option<Self> {
        match value {
            "user" => Some(Self::User),
            "assistant" => Some(Self::Assistant),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatMessage {
    pub role: ChatRole,
    pub content: String,
}

/// 会話に含める発言の最大件数（直近のものを残す）。
pub const MAX_CHAT_MESSAGES: usize = 20;
/// 1件の発言の最大文字数。超えた分は切り捨てる。
pub const MAX_CHAT_MESSAGE_CHARS: usize = 4_000;

/// 拡張から届いた発言を整える。role が user/assistant 以外のもの・空のものを捨て、
/// 1件の長さと件数を制限し、先頭が assistant にならないようにする。
pub fn normalize_chat_messages<'a>(
    raw: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> Vec<ChatMessage> {
    let mut messages: Vec<ChatMessage> = raw
        .into_iter()
        .filter_map(|(role, content)| {
            let role = ChatRole::from_wire(role)?;
            let content = content.trim();
            if content.is_empty() {
                return None;
            }
            Some(ChatMessage {
                role,
                content: content.chars().take(MAX_CHAT_MESSAGE_CHARS).collect(),
            })
        })
        .collect();
    if messages.len() > MAX_CHAT_MESSAGES {
        messages.drain(..messages.len() - MAX_CHAT_MESSAGES);
    }
    while messages
        .first()
        .is_some_and(|m| m.role == ChatRole::Assistant)
    {
        messages.remove(0);
    }
    messages
}

/// 動画についてのチャット要求。要約と同じプロバイダー・モデル・エフォート・思考の設定を使う。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatRequest {
    pub model: String,
    /// 指示・動画タイトル・要約を含むシステム指示。
    pub system: String,
    /// 時刻付きの字幕。プロンプトキャッシュの対象にする。
    pub transcript: String,
    /// 正規化済みの会話（末尾は利用者の発言）。
    pub messages: Vec<ChatMessage>,
    pub reasoning: Reasoning,
    pub effort: Option<String>,
}

/// チャットの応答（構造化出力なしの普通の文章）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatResponse {
    pub text: String,
}

/// 拡張から届いたエフォートを、許された段階だけに絞る。
pub fn allowed_effort(value: Option<&str>, allowed: &[&str]) -> Option<String> {
    value
        .filter(|level| allowed.contains(level))
        .map(str::to_string)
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

    /// 動画についての質問に答える。既定では未対応。
    fn chat(&self, request: &ChatRequest, credential: &str) -> Result<ChatResponse, ProviderError> {
        self.chat_stream(request, credential, &mut |_| {})
    }

    /// 生成途中の本文を`on_text`へ増分で渡しながら答える。
    fn chat_stream(
        &self,
        request: &ChatRequest,
        credential: &str,
        on_text: &mut dyn FnMut(&str),
    ) -> Result<ChatResponse, ProviderError> {
        let _ = (request, credential, on_text);
        Err(ProviderError::InvalidRequest(
            "このプロバイダーはチャットに未対応です".into(),
        ))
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
    fn chat_messages_are_sanitized_and_limited() {
        let long = "あ".repeat(MAX_CHAT_MESSAGE_CHARS + 50);
        let messages = normalize_chat_messages([
            ("assistant", "先頭の assistant は捨てる"),
            ("system", "別の role は捨てる"),
            ("user", "  質問1  "),
            ("assistant", "   "),
            ("assistant", "回答1"),
            ("user", long.as_str()),
        ]);
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0].role, ChatRole::User);
        assert_eq!(messages[0].content, "質問1");
        assert_eq!(messages[2].content.chars().count(), MAX_CHAT_MESSAGE_CHARS);

        let many: Vec<(String, String)> = (0..30)
            .map(|i| ("user".to_string(), format!("q{i}")))
            .collect();
        let limited = normalize_chat_messages(many.iter().map(|(r, c)| (r.as_str(), c.as_str())));
        assert_eq!(limited.len(), MAX_CHAT_MESSAGES);
        assert_eq!(limited.last().unwrap().content, "q29");
        assert_eq!(limited[0].content, "q10");
    }

    #[test]
    fn chat_is_unsupported_by_default() {
        let request = ChatRequest {
            model: "m".into(),
            system: "s".into(),
            transcript: "t".into(),
            messages: vec![],
            reasoning: Reasoning::Default,
            effort: None,
        };
        assert!(matches!(
            EchoProvider.chat(&request, "k"),
            Err(ProviderError::InvalidRequest(_))
        ));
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
