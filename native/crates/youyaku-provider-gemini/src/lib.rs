//! Gemini Developer API用プロバイダー。
//!
//! Gemini固有のURL、JSON形式、HTTPエラー解釈をこのcrateだけに閉じ込める。
//! 別APIへ対応するときは`AiProvider`を実装する別crateを追加する。

use std::time::Duration;

use reqwest::{StatusCode, blocking::Client};
use serde::{Deserialize, Serialize};
use youyaku_core::{
    AiProvider, ProviderDescriptor, ProviderError, SummaryRequest, SummaryResponse,
};

const DEFAULT_ENDPOINT: &str = "https://generativelanguage.googleapis.com";
const DEFAULT_MODEL: &str = "gemini-3.1-flash-lite";

pub struct GeminiProvider {
    client: Client,
    endpoint: String,
}

impl GeminiProvider {
    pub fn new() -> Result<Self, ProviderError> {
        let client = Client::builder()
            .timeout(Duration::from_secs(180))
            .build()
            .map_err(|error| ProviderError::Network(error.to_string()))?;
        Ok(Self {
            client,
            endpoint: DEFAULT_ENDPOINT.into(),
        })
    }

    #[cfg(test)]
    fn with_endpoint(endpoint: &str) -> Result<Self, ProviderError> {
        let mut provider = Self::new()?;
        provider.endpoint = endpoint.trim_end_matches('/').into();
        Ok(provider)
    }

    fn validate_request(request: &SummaryRequest) -> Result<(), ProviderError> {
        if request.model.is_empty()
            || !request
                .model
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        {
            return Err(ProviderError::InvalidRequest(
                "モデル名に使用できない文字があります".into(),
            ));
        }
        if request.prompt.trim().is_empty() {
            return Err(ProviderError::InvalidRequest("プロンプトが空です".into()));
        }
        if request.transcript.trim().is_empty() {
            return Err(ProviderError::InvalidRequest("字幕が空です".into()));
        }
        Ok(())
    }

    fn parse_response(body: &str) -> Result<String, ProviderError> {
        let response: GeminiResponse = serde_json::from_str(body)
            .map_err(|error| ProviderError::InvalidResponse(error.to_string()))?;
        let text = response
            .candidates
            .into_iter()
            .flat_map(|candidate| candidate.content.parts)
            .filter_map(|part| part.text)
            .collect::<Vec<_>>()
            .join("");
        if text.trim().is_empty() {
            return Err(ProviderError::InvalidResponse(
                "候補にテキストがありません".into(),
            ));
        }
        Ok(text)
    }
}

impl AiProvider for GeminiProvider {
    fn descriptor(&self) -> ProviderDescriptor {
        ProviderDescriptor {
            id: "gemini".into(),
            display_name: "Google Gemini".into(),
            default_model: DEFAULT_MODEL.into(),
            credential_label: "Gemini APIキー".into(),
        }
    }

    fn summarize(
        &self,
        request: &SummaryRequest,
        credential: &str,
    ) -> Result<SummaryResponse, ProviderError> {
        Self::validate_request(request)?;
        if credential.trim().is_empty() {
            return Err(ProviderError::Authentication("APIキーが空です".into()));
        }

        let url = format!(
            "{}/v1beta/models/{}:generateContent",
            self.endpoint, request.model
        );
        let body = GeminiRequest {
            contents: vec![GeminiContent {
                role: "user",
                parts: vec![GeminiPart {
                    text: format!("{}\n\n## 字幕\n{}", request.prompt, request.transcript),
                }],
            }],
            generation_config: GeminiGenerationConfig {
                response_mime_type: "application/json",
            },
        };

        let response = self
            .client
            .post(url)
            .header("x-goog-api-key", credential)
            .json(&body)
            .send()
            .map_err(|error| ProviderError::Network(error.to_string()))?;
        let status = response.status();
        let response_body = response
            .text()
            .map_err(|error| ProviderError::Network(error.to_string()))?;

        if !status.is_success() {
            let message = parse_error_message(&response_body)
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            return Err(match status {
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                    ProviderError::Authentication(message)
                }
                StatusCode::TOO_MANY_REQUESTS => ProviderError::RateLimit(message),
                _ => ProviderError::Remote(message),
            });
        }

        Ok(SummaryResponse {
            text: Self::parse_response(&response_body)?,
        })
    }
}

fn parse_error_message(body: &str) -> Option<String> {
    let response: GeminiErrorEnvelope = serde_json::from_str(body).ok()?;
    response.error.map(|error| error.message)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GeminiRequest {
    contents: Vec<GeminiContent>,
    generation_config: GeminiGenerationConfig,
}

#[derive(Serialize)]
struct GeminiContent {
    role: &'static str,
    parts: Vec<GeminiPart>,
}

#[derive(Serialize)]
struct GeminiPart {
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GeminiGenerationConfig {
    response_mime_type: &'static str,
}

#[derive(Deserialize)]
struct GeminiResponse {
    #[serde(default)]
    candidates: Vec<GeminiCandidate>,
}

#[derive(Deserialize)]
struct GeminiCandidate {
    content: GeminiResponseContent,
}

#[derive(Deserialize)]
struct GeminiResponseContent {
    #[serde(default)]
    parts: Vec<GeminiResponsePart>,
}

#[derive(Deserialize)]
struct GeminiResponsePart {
    text: Option<String>,
}

#[derive(Deserialize)]
struct GeminiErrorEnvelope {
    error: Option<GeminiErrorBody>,
}

#[derive(Deserialize)]
struct GeminiErrorBody {
    message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descriptor_exposes_provider_defaults() {
        let provider = GeminiProvider::with_endpoint("https://example.invalid/").unwrap();
        let descriptor = provider.descriptor();
        assert_eq!(descriptor.id, "gemini");
        assert_eq!(descriptor.default_model, DEFAULT_MODEL);
    }

    #[test]
    fn parses_text_from_multiple_parts() {
        let body = r#"{"candidates":[{"content":{"parts":[{"text":"前半"},{"text":"後半"}]}}]}"#;
        assert_eq!(GeminiProvider::parse_response(body).unwrap(), "前半後半");
    }

    #[test]
    fn rejects_model_path_injection() {
        let request = SummaryRequest {
            model: "../other".into(),
            prompt: "prompt".into(),
            transcript: "transcript".into(),
        };
        assert!(matches!(
            GeminiProvider::validate_request(&request),
            Err(ProviderError::InvalidRequest(_))
        ));
    }
}
