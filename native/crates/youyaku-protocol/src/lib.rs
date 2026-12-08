//! WebExtensionとローカルCompanionの間で共有するJSONプロトコル。
//!
//! `type`で要求を判別し、未知のプロバイダーでもプロトコル自体は変えずに
//! `provider`と`model`を差し替えられる形にしている。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use youyaku_core::ProviderDescriptor;

pub const PROTOCOL_VERSION: u32 = 2;
pub const DEFAULT_PROVIDER: &str = "gemini";

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "type")]
pub enum HostRequest {
    #[serde(rename = "ping")]
    Ping {
        #[serde(default, rename = "requestId")]
        request_id: Option<String>,
    },
    #[serde(rename = "listProviders")]
    ListProviders {
        #[serde(default, rename = "requestId")]
        request_id: Option<String>,
    },
    #[serde(rename = "listModels")]
    ListModels {
        #[serde(default)]
        provider: Option<String>,
        #[serde(default, rename = "requestId")]
        request_id: Option<String>,
    },
    #[serde(rename = "getStatus")]
    GetStatus {
        #[serde(default)]
        provider: Option<String>,
        #[serde(default, rename = "requestId")]
        request_id: Option<String>,
    },
    #[serde(rename = "setCredential", alias = "setApiKey")]
    SetCredential {
        #[serde(default)]
        provider: Option<String>,
        #[serde(rename = "apiKey")]
        api_key: String,
        #[serde(default, rename = "requestId")]
        request_id: Option<String>,
    },
    #[serde(rename = "deleteCredential", alias = "deleteApiKey")]
    DeleteCredential {
        #[serde(default)]
        provider: Option<String>,
        #[serde(default, rename = "requestId")]
        request_id: Option<String>,
    },
    #[serde(rename = "summarize")]
    Summarize {
        #[serde(default)]
        provider: Option<String>,
        model: String,
        prompt: String,
        transcript: String,
        /// `"off"`で思考を止める。未指定・その他はプロバイダーの既定。
        #[serde(default)]
        thinking: Option<String>,
        /// エフォートの段階。未指定はモデルの既定。
        #[serde(default)]
        effort: Option<String>,
        /// trueのとき、Companionは完了前に`{"event":"delta","text":…}`を複数回返す。
        /// Chromeの`connectNative`の接続でだけ使う（`sendNativeMessage`は最初の応答で閉じる）。
        #[serde(default)]
        stream: bool,
        #[serde(default, rename = "requestId")]
        request_id: Option<String>,
    },
    #[serde(rename = "chat")]
    Chat {
        #[serde(default)]
        provider: Option<String>,
        model: String,
        /// 指示・動画タイトル・要約を含むシステム指示。
        system: String,
        /// 時刻付きの字幕。
        transcript: String,
        /// 会話。`role`が`user`／`assistant`以外のものはCompanionが捨てる。
        #[serde(default)]
        messages: Vec<ChatMessageWire>,
        #[serde(default)]
        thinking: Option<String>,
        #[serde(default)]
        effort: Option<String>,
        #[serde(default)]
        stream: bool,
        #[serde(default, rename = "requestId")]
        request_id: Option<String>,
    },
    #[serde(rename = "appendLog")]
    AppendLog {
        #[serde(default)]
        entry: Value,
        #[serde(default)]
        generation: Option<u64>,
    },
    #[serde(rename = "appendLogs")]
    AppendLogs {
        #[serde(default)]
        entries: Vec<Value>,
        #[serde(default)]
        generation: Option<u64>,
    },
    #[serde(rename = "clearLogFile")]
    ClearLogFile {
        #[serde(default)]
        generation: Option<u64>,
    },
}

/// 拡張から届くチャットの1発言。
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct ChatMessageWire {
    pub role: String,
    pub content: String,
}

impl HostRequest {
    /// 完了前に`delta`フレームを返す要求か。
    pub fn wants_stream(&self) -> bool {
        matches!(
            self,
            Self::Summarize { stream: true, .. } | Self::Chat { stream: true, .. }
        )
    }

    pub fn request_id(&self) -> Option<&str> {
        match self {
            Self::Ping { request_id }
            | Self::ListProviders { request_id }
            | Self::ListModels { request_id, .. }
            | Self::GetStatus { request_id, .. }
            | Self::SetCredential { request_id, .. }
            | Self::DeleteCredential { request_id, .. }
            | Self::Summarize { request_id, .. }
            | Self::Chat { request_id, .. } => request_id.as_deref(),
            Self::AppendLog { .. } | Self::AppendLogs { .. } | Self::ClearLogFile { .. } => None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderList {
    pub protocol_version: u32,
    pub providers: Vec<ProviderDescriptor>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_v1_legacy_api_key_message() {
        let request: HostRequest =
            serde_json::from_str(r#"{"type":"setApiKey","apiKey":"secret"}"#).unwrap();

        assert!(matches!(
            request,
            HostRequest::SetCredential { provider: None, api_key, .. } if api_key == "secret"
        ));
    }

    #[test]
    fn accepts_provider_aware_summary_message() {
        let request: HostRequest = serde_json::from_str(
            r#"{"type":"summarize","provider":"gemini","model":"m","prompt":"p","transcript":"t"}"#,
        )
        .unwrap();

        assert!(matches!(
            request,
            HostRequest::Summarize { provider: Some(provider), thinking: None, .. } if provider == "gemini"
        ));

        let with_thinking: HostRequest = serde_json::from_str(
            r#"{"type":"summarize","provider":"claude","model":"m","prompt":"p","transcript":"t","thinking":"off"}"#,
        )
        .unwrap();
        assert!(matches!(
            with_thinking,
            HostRequest::Summarize { thinking: Some(value), .. } if value == "off"
        ));
    }

    #[test]
    fn accepts_chat_message() {
        let request: HostRequest = serde_json::from_str(
            r#"{"type":"chat","provider":"claude","model":"m","system":"s","transcript":"[0:01] t",
                "messages":[{"role":"user","content":"q"},{"role":"tool","content":"x"}],
                "thinking":"off","effort":"low","stream":true,"requestId":"c1"}"#,
        )
        .unwrap();
        assert_eq!(request.request_id(), Some("c1"));
        assert!(request.wants_stream());
        match request {
            HostRequest::Chat {
                provider,
                messages,
                thinking,
                effort,
                ..
            } => {
                assert_eq!(provider.as_deref(), Some("claude"));
                assert_eq!(messages.len(), 2);
                assert_eq!(messages[0].role, "user");
                assert_eq!(thinking.as_deref(), Some("off"));
                assert_eq!(effort.as_deref(), Some("low"));
            }
            other => panic!("unexpected {other:?}"),
        }
        let minimal: HostRequest =
            serde_json::from_str(r#"{"type":"chat","model":"m","system":"s","transcript":"t"}"#)
                .unwrap();
        assert!(!minimal.wants_stream());
    }

    #[test]
    fn accepts_provider_aware_model_list_message() {
        let request: HostRequest = serde_json::from_str(
            r#"{"type":"listModels","provider":"gemini","requestId":"models-1"}"#,
        )
        .unwrap();
        assert!(
            matches!(request, HostRequest::ListModels { provider: Some(provider), request_id: Some(id) } if provider == "gemini" && id == "models-1")
        );
    }
}
