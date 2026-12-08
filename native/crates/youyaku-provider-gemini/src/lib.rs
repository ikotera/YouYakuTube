//! Gemini Developer API用プロバイダー。
//!
//! Gemini固有のURL、JSON形式、HTTPエラー解釈をこのcrateだけに閉じ込める。
//! 別APIへ対応するときは`AiProvider`を実装する別crateを追加する。

use std::{
    io::{BufRead, BufReader},
    time::Duration,
};

use reqwest::{StatusCode, blocking::Client};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use youyaku_core::{
    AiProvider, ChatRequest, ChatResponse, ChatRole, ModelDescriptor, ProviderDescriptor,
    ProviderError, SummaryRequest, SummaryResponse,
};

const DEFAULT_ENDPOINT: &str = "https://generativelanguage.googleapis.com";
const DEFAULT_MODEL: &str = "gemini-3.5-flash-lite";
/// Gemini 3 系の thinkingLevel（2026-12-02 に実 API で4段階とも受け付けを確認）。
const EFFORT_LEVELS: [&str; 4] = ["minimal", "low", "medium", "high"];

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

    fn validate_chat(request: &ChatRequest) -> Result<(), ProviderError> {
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
        if request.transcript.trim().is_empty() {
            return Err(ProviderError::InvalidRequest("字幕が空です".into()));
        }
        if request.messages.last().map(|m| m.role) != Some(ChatRole::User) {
            return Err(ProviderError::InvalidRequest("質問が空です".into()));
        }
        Ok(())
    }

    /// systemInstruction に指示（タイトル・要約を含む）と字幕を入れ、会話を user／model で渡す。
    /// 要約と違い、JSON出力は指定しない（普通の文章で答えさせる）。
    fn chat_body(request: &ChatRequest) -> Value {
        let contents: Vec<Value> = request
            .messages
            .iter()
            .map(|message| {
                json!({
                    "role": match message.role {
                        ChatRole::User => "user",
                        ChatRole::Assistant => "model",
                    },
                    "parts": [{ "text": message.content }],
                })
            })
            .collect();
        let mut body = json!({
            "systemInstruction": {
                "parts": [{ "text": format!("{}\n\n## 字幕（時刻付き）\n{}", request.system, request.transcript) }],
            },
            "contents": contents,
        });
        if let Some(thinking_level) =
            youyaku_core::allowed_effort(request.effort.as_deref(), &EFFORT_LEVELS)
        {
            body["generationConfig"] =
                json!({ "thinkingConfig": { "thinkingLevel": thinking_level } });
        }
        body
    }

    /// SSEの`data:`行から本文を取り出す。思考の要約（thought）は含めない。
    fn sse_text(line: &str) -> Result<Option<String>, ProviderError> {
        let Some(data) = line.trim_end_matches('\r').strip_prefix("data:") else {
            return Ok(None);
        };
        let chunk: GeminiResponse = serde_json::from_str(data.trim())
            .map_err(|error| ProviderError::InvalidResponse(error.to_string()))?;
        let text: String = chunk
            .candidates
            .into_iter()
            .flat_map(|candidate| candidate.content.parts)
            .filter_map(|part| part.text)
            .collect();
        Ok((!text.is_empty()).then_some(text))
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

    fn list_models(&self, credential: &str) -> Result<Vec<ModelDescriptor>, ProviderError> {
        if credential.trim().is_empty() {
            return Err(ProviderError::Authentication("APIキーが空です".into()));
        }
        let mut models = Vec::new();
        let mut page_token: Option<String> = None;
        // models.listはページ分割される。最初の50件だけで選択肢を欠落させない。
        for _ in 0..10 {
            let mut url = reqwest::Url::parse(&format!("{}/v1beta/models", self.endpoint))
                .map_err(|error| ProviderError::InvalidRequest(error.to_string()))?;
            {
                // URL APIにエンコードさせ、サーバー由来のページトークンを文字列連結しない。
                let mut query = url.query_pairs_mut();
                query.append_pair("pageSize", "1000");
                if let Some(token) = page_token.as_deref() {
                    query.append_pair("pageToken", token);
                }
            }
            let response = self
                .client
                .get(url)
                .timeout(Duration::from_secs(12))
                .header("x-goog-api-key", credential)
                .send()
                .map_err(|error| ProviderError::Network(error.to_string()))?;
            let status = response.status();
            let body = response
                .text()
                .map_err(|error| ProviderError::Network(error.to_string()))?;
            if !status.is_success() {
                let message = parse_error_message(&body)
                    .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
                return Err(match status {
                    StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                        ProviderError::Authentication(message)
                    }
                    StatusCode::TOO_MANY_REQUESTS => ProviderError::RateLimit(message),
                    _ => ProviderError::Remote(message),
                });
            }
            let page: GeminiModelList = serde_json::from_str(&body)
                .map_err(|error| ProviderError::InvalidResponse(error.to_string()))?;
            models.extend(page.models.into_iter().filter_map(GeminiModel::for_summary));
            page_token = page.next_page_token.filter(|token| !token.is_empty());
            if page_token.is_none() {
                models.sort_by(|a, b| a.id.cmp(&b.id));
                models.dedup_by(|a, b| a.id == b.id);
                return Ok(models);
            }
        }
        Err(ProviderError::InvalidResponse(
            "モデル一覧のページ数が上限を超えました".into(),
        ))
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
                thinking_config: youyaku_core::allowed_effort(
                    request.effort.as_deref(),
                    &EFFORT_LEVELS,
                )
                .map(|thinking_level| GeminiThinkingConfig { thinking_level }),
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

    /// `streamGenerateContent?alt=sse`で受け取り、本文の増分を`on_text`へ渡す。
    fn chat_stream(
        &self,
        request: &ChatRequest,
        credential: &str,
        on_text: &mut dyn FnMut(&str),
    ) -> Result<ChatResponse, ProviderError> {
        Self::validate_chat(request)?;
        if credential.trim().is_empty() {
            return Err(ProviderError::Authentication("APIキーが空です".into()));
        }
        let url = format!(
            "{}/v1beta/models/{}:streamGenerateContent?alt=sse",
            self.endpoint, request.model
        );
        let response = self
            .client
            .post(url)
            .header("x-goog-api-key", credential)
            .json(&Self::chat_body(request))
            .send()
            .map_err(|error| ProviderError::Network(error.to_string()))?;
        let status = response.status();
        if !status.is_success() {
            let response_body = response
                .text()
                .map_err(|error| ProviderError::Network(error.to_string()))?;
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
        let mut text = String::new();
        for line in BufReader::new(response).lines() {
            let line = line.map_err(|error| ProviderError::Network(error.to_string()))?;
            if let Some(delta) = Self::sse_text(&line)? {
                text.push_str(&delta);
                on_text(&delta);
            }
        }
        if text.trim().is_empty() {
            return Err(ProviderError::InvalidResponse(
                "候補にテキストがありません".into(),
            ));
        }
        Ok(ChatResponse { text })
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
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_config: Option<GeminiThinkingConfig>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GeminiThinkingConfig {
    thinking_level: String,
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GeminiModelList {
    #[serde(default)]
    models: Vec<GeminiModel>,
    next_page_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GeminiModel {
    name: String,
    display_name: Option<String>,
    #[serde(default)]
    supported_generation_methods: Vec<String>,
    /// 思考に対応するモデルだけ true。エフォートの選択肢を出すかに使う。
    #[serde(default)]
    thinking: bool,
}

impl GeminiModel {
    fn for_summary(self) -> Option<ModelDescriptor> {
        // models.listには画像・音声・埋め込み系も含まれる。要約のJSONテキスト
        // 生成に使う候補だけを表示し、APIへ渡すIDはmodels/を除いた値にする。
        let id = self.name.strip_prefix("models/")?;
        if !id.starts_with("gemini-")
            || ["-image", "-tts", "-audio", "-embedding"]
                .iter()
                .any(|part| id.contains(part))
            || !self
                .supported_generation_methods
                .iter()
                .any(|method| method == "generateContent")
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        {
            return None;
        }
        Some(ModelDescriptor {
            effort_levels: if self.thinking {
                EFFORT_LEVELS
                    .iter()
                    .map(|level| level.to_string())
                    .collect()
            } else {
                Vec::new()
            },
            id: id.into(),
            display_name: self
                .display_name
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| id.into()),
        })
    }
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

    fn chat_request(effort: Option<&str>) -> ChatRequest {
        ChatRequest {
            model: "gemini-3.5-flash-lite".into(),
            system: "指示と要約".into(),
            transcript: "[0:01] 字幕".into(),
            messages: youyaku_core::normalize_chat_messages([
                ("user", "質問1"),
                ("assistant", "回答1"),
                ("user", "質問2"),
            ]),
            reasoning: youyaku_core::Reasoning::Default,
            effort: effort.map(str::to_string),
        }
    }

    #[test]
    fn chat_body_uses_system_instruction_and_model_role() {
        let body = GeminiProvider::chat_body(&chat_request(None));
        let system = body["systemInstruction"]["parts"][0]["text"]
            .as_str()
            .unwrap();
        assert!(system.starts_with("指示と要約"));
        assert!(system.contains("[0:01] 字幕"));
        let roles: Vec<&str> = body["contents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|content| content["role"].as_str().unwrap())
            .collect();
        assert_eq!(roles, ["user", "model", "user"]);
        assert_eq!(body["contents"][2]["parts"][0]["text"], "質問2");
        // JSON出力は指定しない。
        assert!(body.get("generationConfig").is_none());
        let with_effort = GeminiProvider::chat_body(&chat_request(Some("high")));
        assert_eq!(
            with_effort["generationConfig"]["thinkingConfig"]["thinkingLevel"],
            "high"
        );
        assert!(
            with_effort["generationConfig"]
                .get("responseMimeType")
                .is_none()
        );
        let disallowed = GeminiProvider::chat_body(&chat_request(Some("max")));
        assert!(disallowed.get("generationConfig").is_none());
    }

    #[test]
    fn chat_validation_and_sse_parsing() {
        let mut bad = chat_request(None);
        bad.model = "../x".into();
        assert!(matches!(
            GeminiProvider::validate_chat(&bad),
            Err(ProviderError::InvalidRequest(_))
        ));
        let mut ends_with_model = chat_request(None);
        ends_with_model.messages.pop();
        assert!(matches!(
            GeminiProvider::validate_chat(&ends_with_model),
            Err(ProviderError::InvalidRequest(_))
        ));
        assert!(GeminiProvider::validate_chat(&chat_request(None)).is_ok());
        let line =
            r#"data: {"candidates":[{"content":{"parts":[{"text":"答え"},{"text":"です"}]}}]}"#;
        assert_eq!(
            GeminiProvider::sse_text(line).unwrap().as_deref(),
            Some("答えです")
        );
        assert_eq!(GeminiProvider::sse_text("").unwrap(), None);
        assert_eq!(GeminiProvider::sse_text("event: x").unwrap(), None);
        assert!(GeminiProvider::sse_text("data: {broken").is_err());
    }

    #[test]
    fn rejects_model_path_injection() {
        let request = SummaryRequest {
            model: "../other".into(),
            prompt: "prompt".into(),
            transcript: "transcript".into(),
            reasoning: youyaku_core::Reasoning::Default,
            effort: None,
        };
        assert!(matches!(
            GeminiProvider::validate_request(&request),
            Err(ProviderError::InvalidRequest(_))
        ));
    }

    #[test]
    fn effort_becomes_thinking_level_only_when_allowed() {
        let config = |effort: Option<&str>| {
            serde_json::to_value(GeminiGenerationConfig {
                response_mime_type: "application/json",
                thinking_config: youyaku_core::allowed_effort(effort, &EFFORT_LEVELS)
                    .map(|thinking_level| GeminiThinkingConfig { thinking_level }),
            })
            .unwrap()
        };
        assert_eq!(
            config(Some("high"))["thinkingConfig"]["thinkingLevel"],
            "high"
        );
        assert!(config(Some("max")).get("thinkingConfig").is_none());
        assert!(config(None).get("thinkingConfig").is_none());
        let model: GeminiModel = serde_json::from_str(
            r#"{"name":"models/gemini-3-flash","supportedGenerationMethods":["generateContent"],"thinking":true}"#,
        )
        .unwrap();
        assert_eq!(model.for_summary().unwrap().effort_levels.len(), 4);
    }

    #[test]
    fn list_filters_non_text_and_non_generation_models() {
        let page: GeminiModelList = serde_json::from_str(r#"{
          "models": [
            {"name":"models/gemini-3.5-flash-lite","displayName":"Gemini 3.5 Flash-Lite","supportedGenerationMethods":["generateContent"]},
            {"name":"models/gemini-3.1-flash-image","supportedGenerationMethods":["generateContent"]},
            {"name":"models/gemini-embedding-001","supportedGenerationMethods":["embedContent"]},
            {"name":"models/other-model","supportedGenerationMethods":["generateContent"]}
          ], "nextPageToken":"next"
        }"#).unwrap();
        assert_eq!(page.next_page_token.as_deref(), Some("next"));
        let selected: Vec<_> = page
            .models
            .into_iter()
            .filter_map(GeminiModel::for_summary)
            .collect();
        assert_eq!(
            selected,
            vec![ModelDescriptor {
                id: "gemini-3.5-flash-lite".into(),
                display_name: "Gemini 3.5 Flash-Lite".into(),
                effort_levels: vec![],
            }]
        );
    }
}
