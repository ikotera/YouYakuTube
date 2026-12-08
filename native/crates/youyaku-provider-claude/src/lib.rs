//! Anthropic Claude API（Messages API）用プロバイダー。
//!
//! Claude固有のURL、ヘッダー、JSON形式、HTTPエラー解釈をこのcrateだけに閉じ込める。
//! 仕様は 2026-12-02 時点の公式ドキュメント（platform.claude.com/docs）で確認した。

use std::{
    io::{BufRead, BufReader},
    time::Duration,
};

use reqwest::{StatusCode, blocking::Client};
use serde::Deserialize;
use serde_json::{Value, json};
use youyaku_core::{
    AiProvider, ChatRequest, ChatResponse, ChatRole, ModelDescriptor, ProviderDescriptor,
    ProviderError, Reasoning, SummaryRequest, SummaryResponse,
};

const DEFAULT_ENDPOINT: &str = "https://api.anthropic.com";
const DEFAULT_MODEL: &str = "claude-haiku-5-5";
const ANTHROPIC_VERSION: &str = "2023-06-01";
/// Messages API の output_config.effort（2026-12-02 時点）。
const EFFORT_LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
/// 要約本文は最大20,000文字（background.jsのMAX_SUMMARY_CHARACTERS）。
/// 日本語は概ね1文字1トークン前後のため、JSONの記号と思考分を含めても収まる上限にする。
/// 現行のClaudeモデルの同期出力上限（64K〜128K）より小さい。
const MAX_OUTPUT_TOKENS: u32 = 32_000;
/// チャットの回答の上限。思考の分を含めても収まる大きさにする。
const MAX_CHAT_OUTPUT_TOKENS: u32 = 16_000;

pub struct ClaudeProvider {
    client: Client,
    endpoint: String,
}

impl ClaudeProvider {
    pub fn new() -> Result<Self, ProviderError> {
        let client = Client::builder()
            // 長い字幕の要約は数分かかることがある。background.jsの期限（450秒）より短くする。
            .timeout(Duration::from_secs(300))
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
        if !is_safe_model_id(&request.model) {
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

    fn request_body(request: &SummaryRequest, thinking: ThinkingAttempt) -> Value {
        let mut body = json!({
            "model": request.model,
            "max_tokens": MAX_OUTPUT_TOKENS,
            "messages": [{
                "role": "user",
                "content": format!("{}\n\n## 字幕\n{}", request.prompt, request.transcript),
            }],
            // 表示側はsummary/key_points/conclusionをJSONとして読むため、
            // 構造化出力でコードフェンスや前置きの混入を防ぐ。
            "output_config": { "format": { "type": "json_schema", "schema": summary_schema() } },
        });
        if let Some(effort) =
            youyaku_core::allowed_effort(request.effort.as_deref(), &EFFORT_LEVELS)
        {
            body["output_config"]["effort"] = json!(effort);
        }
        match thinking {
            ThinkingAttempt::ModelDefault => {}
            ThinkingAttempt::Disabled => body["thinking"] = json!({ "type": "disabled" }),
            ThinkingAttempt::BetweenTools => body["thinking"] = json!({ "type": "between_tools" }),
            ThinkingAttempt::LowEffort => body["output_config"]["effort"] = json!("low"),
        }
        body
    }

    fn validate_chat(request: &ChatRequest) -> Result<(), ProviderError> {
        if !is_safe_model_id(&request.model) {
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

    /// system に指示（動画タイトル・要約を含む）と字幕を別ブロックで入れ、字幕の末尾に
    /// `cache_control`を付ける。2回目以降の質問では字幕部分をプロンプトキャッシュから読める。
    fn chat_request_body(request: &ChatRequest, thinking: ThinkingAttempt) -> Value {
        let messages: Vec<Value> = request
            .messages
            .iter()
            .map(|message| {
                json!({
                    "role": match message.role {
                        ChatRole::User => "user",
                        ChatRole::Assistant => "assistant",
                    },
                    "content": message.content,
                })
            })
            .collect();
        let mut body = json!({
            "model": request.model,
            "max_tokens": MAX_CHAT_OUTPUT_TOKENS,
            "system": [
                { "type": "text", "text": request.system },
                {
                    "type": "text",
                    "text": format!("## 字幕（時刻付き）\n{}", request.transcript),
                    "cache_control": { "type": "ephemeral" },
                },
            ],
            "messages": messages,
        });
        if let Some(effort) =
            youyaku_core::allowed_effort(request.effort.as_deref(), &EFFORT_LEVELS)
        {
            body["output_config"] = json!({ "effort": effort });
        }
        match thinking {
            ThinkingAttempt::ModelDefault => {}
            ThinkingAttempt::Disabled => body["thinking"] = json!({ "type": "disabled" }),
            ThinkingAttempt::BetweenTools => body["thinking"] = json!({ "type": "between_tools" }),
            ThinkingAttempt::LowEffort => body["output_config"] = json!({ "effort": "low" }),
        }
        body
    }

    /// 思考の指定を順に試しながらストリーミングで送り、本文と停止理由を返す。
    fn post_stream(
        &self,
        credential: &str,
        reasoning: Reasoning,
        build_body: &dyn Fn(ThinkingAttempt) -> Value,
        on_text: &mut dyn FnMut(&str),
    ) -> Result<(String, Option<String>), ProviderError> {
        if credential.trim().is_empty() {
            return Err(ProviderError::Authentication("APIキーが空です".into()));
        }
        let attempts = thinking_attempts(reasoning);
        for (index, attempt) in attempts.iter().enumerate() {
            let mut body = build_body(*attempt);
            body["stream"] = json!(true);
            let response = self
                .client
                .post(format!("{}/v1/messages", self.endpoint))
                .header("x-api-key", credential)
                .header("anthropic-version", ANTHROPIC_VERSION)
                .json(&body)
                .send()
                .map_err(|error| ProviderError::Network(error.to_string()))?;
            let status = response.status();
            if status.is_success() {
                return read_stream_state(BufReader::new(response), on_text);
            }
            let body = response
                .text()
                .map_err(|error| ProviderError::Network(error.to_string()))?;
            let message =
                parse_error_message(&body).unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            // モデルが受け付けない思考の指定は400で即座に返る。次の方法で止め直す。
            if index + 1 < attempts.len() && rejects_thinking_setting(status, &message) {
                continue;
            }
            return Err(classify_status(status, message));
        }
        Err(ProviderError::InvalidRequest(
            "思考の設定をモデルが受け付けませんでした".into(),
        ))
    }

    fn get(&self, url: reqwest::Url, credential: &str) -> Result<String, ProviderError> {
        let response = self
            .client
            .get(url)
            .timeout(Duration::from_secs(12))
            .header("x-api-key", credential)
            .header("anthropic-version", ANTHROPIC_VERSION)
            .send()
            .map_err(|error| ProviderError::Network(error.to_string()))?;
        read_body(response)
    }
}

impl AiProvider for ClaudeProvider {
    fn descriptor(&self) -> ProviderDescriptor {
        ProviderDescriptor {
            id: "claude".into(),
            display_name: "Anthropic Claude".into(),
            default_model: DEFAULT_MODEL.into(),
            credential_label: "Claude APIキー".into(),
        }
    }

    fn list_models(&self, credential: &str) -> Result<Vec<ModelDescriptor>, ProviderError> {
        if credential.trim().is_empty() {
            return Err(ProviderError::Authentication("APIキーが空です".into()));
        }
        let mut models: Vec<ModelDescriptor> = Vec::new();
        let mut after_id: Option<String> = None;
        // /v1/modelsはafter_idで続きを返す。新しいモデルから順に並ぶため順序は保つ。
        for _ in 0..10 {
            let mut url = reqwest::Url::parse(&format!("{}/v1/models", self.endpoint))
                .map_err(|error| ProviderError::InvalidRequest(error.to_string()))?;
            {
                let mut query = url.query_pairs_mut();
                query.append_pair("limit", "1000");
                if let Some(id) = after_id.as_deref() {
                    query.append_pair("after_id", id);
                }
            }
            let body = self.get(url, credential)?;
            let page: ClaudeModelList = serde_json::from_str(&body)
                .map_err(|error| ProviderError::InvalidResponse(error.to_string()))?;
            for model in page.data.into_iter().filter_map(ClaudeModel::for_summary) {
                if !models.iter().any(|existing| existing.id == model.id) {
                    models.push(model);
                }
            }
            after_id = page.last_id.filter(|id| page.has_more && !id.is_empty());
            if after_id.is_none() {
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
        self.summarize_stream(request, credential, &mut |_| {})
    }

    /// 常にストリーミング（SSE）で受け取る。途中表示に使えるほか、長い生成でも
    /// 接続が無通信にならない。
    fn summarize_stream(
        &self,
        request: &SummaryRequest,
        credential: &str,
        on_text: &mut dyn FnMut(&str),
    ) -> Result<SummaryResponse, ProviderError> {
        Self::validate_request(request)?;
        let (text, stop_reason) = self.post_stream(
            credential,
            request.reasoning,
            &|attempt| Self::request_body(request, attempt),
            on_text,
        )?;
        Ok(SummaryResponse {
            text: finalize_text(text, stop_reason.as_deref())?,
        })
    }

    fn chat_stream(
        &self,
        request: &ChatRequest,
        credential: &str,
        on_text: &mut dyn FnMut(&str),
    ) -> Result<ChatResponse, ProviderError> {
        Self::validate_chat(request)?;
        let (text, stop_reason) = self.post_stream(
            credential,
            request.reasoning,
            &|attempt| Self::chat_request_body(request, attempt),
            on_text,
        )?;
        Ok(ChatResponse {
            text: finalize_chat_text(text, stop_reason.as_deref())?,
        })
    }
}

/// チャットの停止理由を確かめる。上限で途切れた回答は、読める所までを返す
/// （要約と違い、JSONとして壊れる心配が無い）。
fn finalize_chat_text(text: String, stop_reason: Option<&str>) -> Result<String, ProviderError> {
    if stop_reason == Some("max_tokens") && !text.trim().is_empty() {
        return Ok(text);
    }
    finalize_text(text, stop_reason)
}

/// 停止理由を確かめ、途中で切れた・拒否された出力を成功として扱わない。
fn finalize_text(text: String, stop_reason: Option<&str>) -> Result<String, ProviderError> {
    match stop_reason {
        Some("max_tokens") => {
            return Err(ProviderError::InvalidResponse(
                "出力が上限（max_tokens）で途切れました。圧縮率を上げて再試行してください".into(),
            ));
        }
        Some("refusal") => {
            return Err(ProviderError::Remote(
                "Claudeが安全上の理由で応答を拒否しました".into(),
            ));
        }
        _ => {}
    }
    if text.trim().is_empty() {
        return Err(ProviderError::InvalidResponse(
            "応答にテキストがありません".into(),
        ));
    }
    Ok(text)
}

#[derive(Default)]
struct StreamState {
    text: String,
    stop_reason: Option<String>,
}

/// SSEを1行ずつ読み、本文の増分（text_delta）だけを`on_text`へ渡す。
/// 思考（thinking_delta）や署名は表示に使わないため捨てる。本文と停止理由を返す。
fn read_stream_state<R: BufRead>(
    reader: R,
    on_text: &mut dyn FnMut(&str),
) -> Result<(String, Option<String>), ProviderError> {
    let mut state = StreamState::default();
    for line in reader.lines() {
        let line = line.map_err(|error| ProviderError::Network(error.to_string()))?;
        if let Some(delta) = apply_sse_line(&line, &mut state)? {
            on_text(&delta);
        }
    }
    Ok((state.text, state.stop_reason))
}

fn apply_sse_line(line: &str, state: &mut StreamState) -> Result<Option<String>, ProviderError> {
    let Some(data) = line.trim_end_matches('\r').strip_prefix("data:") else {
        return Ok(None);
    };
    let event: Value = serde_json::from_str(data.trim())
        .map_err(|error| ProviderError::InvalidResponse(error.to_string()))?;
    match event["type"].as_str() {
        Some("content_block_delta") if event["delta"]["type"] == "text_delta" => {
            let delta = event["delta"]["text"].as_str().unwrap_or_default();
            state.text.push_str(delta);
            Ok(Some(delta.to_string()))
        }
        Some("message_delta") => {
            if let Some(reason) = event["delta"]["stop_reason"].as_str() {
                state.stop_reason = Some(reason.to_string());
            }
            Ok(None)
        }
        // 200を返した後の失敗（過負荷など）はSSEのerrorイベントで届く。
        Some("error") => {
            let message = event["error"]["message"]
                .as_str()
                .unwrap_or("stream error")
                .to_string();
            Err(if event["error"]["type"] == "overloaded_error" {
                ProviderError::Remote(format!("Claude APIが混雑しています: {message}"))
            } else {
                ProviderError::Remote(message)
            })
        }
        _ => Ok(None),
    }
}

/// 思考を止める指定の候補。モデルにより受け付ける値が違う（2026-12-02 時点:
/// Haiku 5.5 は`disabled`、Sonnet 5.5 は`between_tools`だけを受け付ける）。
/// どちらも拒否されたら、思考を浅くする`effort: low`にする。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ThinkingAttempt {
    ModelDefault,
    Disabled,
    BetweenTools,
    LowEffort,
}

fn thinking_attempts(reasoning: Reasoning) -> Vec<ThinkingAttempt> {
    match reasoning {
        Reasoning::Default => vec![ThinkingAttempt::ModelDefault],
        Reasoning::Off => vec![
            ThinkingAttempt::Disabled,
            ThinkingAttempt::BetweenTools,
            ThinkingAttempt::LowEffort,
        ],
    }
}

fn rejects_thinking_setting(status: StatusCode, message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    status == StatusCode::BAD_REQUEST
        && (message.contains("thinking") || message.contains("effort"))
}

/// background.jsのbuildPromptが指示するJSON構造と同じ形。変更するときは両方を揃える。
fn summary_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "summary": { "type": "string" },
            "key_points": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "timestamp": { "type": "string" },
                        "title": { "type": "string" },
                        "point": { "type": "string" },
                    },
                    "required": ["timestamp", "title", "point"],
                    "additionalProperties": false,
                },
            },
            "conclusion": { "type": "string" },
            "other_conclusions": { "type": "array", "items": { "type": "string" } },
            // 質問の候補は途中表示を邪魔しないよう、末尾寄り（source_modeの前）に置く。
            "suggested_questions": { "type": "array", "items": { "type": "string" } },
            "source_mode": { "type": "string" },
        },
        "required": [
            "summary",
            "key_points",
            "conclusion",
            "other_conclusions",
            "suggested_questions",
            "source_mode"
        ],
        "additionalProperties": false,
    })
}

fn is_safe_model_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn read_body(response: reqwest::blocking::Response) -> Result<String, ProviderError> {
    let status = response.status();
    let body = response
        .text()
        .map_err(|error| ProviderError::Network(error.to_string()))?;
    if status.is_success() {
        return Ok(body);
    }
    let message = parse_error_message(&body).unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
    Err(classify_status(status, message))
}

fn classify_status(status: StatusCode, message: String) -> ProviderError {
    match status.as_u16() {
        401 | 403 => ProviderError::Authentication(message),
        429 => ProviderError::RateLimit(message),
        // 529はAPI全体の過負荷。利用者側の問題ではないため再試行を促す文言にする。
        529 => ProviderError::Remote(format!("Claude APIが混雑しています: {message}")),
        _ => ProviderError::Remote(message),
    }
}

fn parse_error_message(body: &str) -> Option<String> {
    let response: ClaudeErrorEnvelope = serde_json::from_str(body).ok()?;
    response.error.map(|error| error.message)
}

#[derive(Deserialize)]
struct ClaudeErrorEnvelope {
    error: Option<ClaudeErrorBody>,
}

#[derive(Deserialize)]
struct ClaudeErrorBody {
    message: String,
}

#[derive(Deserialize)]
struct ClaudeModelList {
    #[serde(default)]
    data: Vec<ClaudeModel>,
    #[serde(default)]
    has_more: bool,
    last_id: Option<String>,
}

#[derive(Deserialize)]
struct ClaudeModel {
    id: String,
    display_name: Option<String>,
    lifecycle: Option<String>,
    capabilities: Option<Value>,
}

impl ClaudeModel {
    fn for_summary(self) -> Option<ModelDescriptor> {
        // 要約は構造化出力（JSON Schema）を使うため、能力情報があり非対応と分かる
        // モデルは除外する。能力情報が無い旧形式の応答では除外しない。
        let structured = self
            .capabilities
            .as_ref()
            .and_then(|capabilities| capabilities.get("structured_outputs"))
            .and_then(|support| support.get("supported"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if !self.id.starts_with("claude-")
            || !is_safe_model_id(&self.id)
            || self.lifecycle.as_deref() == Some("retired")
            || !structured
        {
            return None;
        }
        // capabilities.effort の各段階のうち supported が true のものを、弱い順に返す。
        let effort_levels = self
            .capabilities
            .as_ref()
            .and_then(|capabilities| capabilities.get("effort"))
            .filter(|effort| effort.get("supported").and_then(Value::as_bool) == Some(true))
            .map(|effort| {
                EFFORT_LEVELS
                    .iter()
                    .filter(|level| effort[**level]["supported"].as_bool() == Some(true))
                    .map(|level| level.to_string())
                    .collect()
            })
            .unwrap_or_default();
        Some(ModelDescriptor {
            effort_levels,
            display_name: self
                .display_name
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| self.id.clone()),
            id: self.id,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(model: &str) -> SummaryRequest {
        SummaryRequest {
            model: model.into(),
            prompt: "prompt".into(),
            transcript: "[0:01] 字幕".into(),
            reasoning: Reasoning::Default,
            effort: None,
        }
    }

    #[test]
    fn descriptor_exposes_provider_defaults() {
        let provider = ClaudeProvider::with_endpoint("https://example.invalid/").unwrap();
        let descriptor = provider.descriptor();
        assert_eq!(descriptor.id, "claude");
        assert_eq!(descriptor.default_model, DEFAULT_MODEL);
    }

    #[test]
    fn request_body_uses_structured_output_and_transcript() {
        let body = ClaudeProvider::request_body(
            &request("claude-haiku-5-5"),
            ThinkingAttempt::ModelDefault,
        );
        assert!(body.get("thinking").is_none());
        assert!(body["output_config"].get("effort").is_none());
        let mut with_effort = request("claude-haiku-5-5");
        with_effort.effort = Some("xhigh".into());
        let body_effort = ClaudeProvider::request_body(&with_effort, ThinkingAttempt::ModelDefault);
        assert_eq!(body_effort["output_config"]["effort"], "xhigh");
        with_effort.effort = Some("minimal".into());
        assert!(
            ClaudeProvider::request_body(&with_effort, ThinkingAttempt::ModelDefault)["output_config"]
                .get("effort")
                .is_none()
        );
        assert_eq!(body["model"], "claude-haiku-5-5");
        assert_eq!(body["max_tokens"], MAX_OUTPUT_TOKENS);
        assert_eq!(body["output_config"]["format"]["type"], "json_schema");
        let schema = &body["output_config"]["format"]["schema"];
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(
            schema["properties"]["key_points"]["items"]["additionalProperties"],
            false
        );
        assert!(
            body["messages"][0]["content"]
                .as_str()
                .unwrap()
                .contains("[0:01] 字幕")
        );
    }

    fn chat_request(effort: Option<&str>) -> ChatRequest {
        ChatRequest {
            model: "claude-haiku-5-5".into(),
            system: "指示と要約".into(),
            transcript: "[0:01] 字幕".into(),
            messages: youyaku_core::normalize_chat_messages([
                ("user", "質問1"),
                ("assistant", "回答1"),
                ("user", "質問2"),
            ]),
            reasoning: Reasoning::Default,
            effort: effort.map(str::to_string),
        }
    }

    #[test]
    fn summary_schema_orders_suggested_questions_before_source_mode() {
        let schema = summary_schema();
        let keys: Vec<&String> = schema["properties"].as_object().unwrap().keys().collect();
        assert_eq!(
            keys,
            [
                "summary",
                "key_points",
                "conclusion",
                "other_conclusions",
                "suggested_questions",
                "source_mode"
            ]
        );
        assert!(
            schema["required"]
                .as_array()
                .unwrap()
                .iter()
                .any(|key| key == "suggested_questions")
        );
    }

    #[test]
    fn chat_body_caches_transcript_and_converts_roles() {
        let body =
            ClaudeProvider::chat_request_body(&chat_request(None), ThinkingAttempt::ModelDefault);
        assert_eq!(body["model"], "claude-haiku-5-5");
        assert_eq!(body["max_tokens"], MAX_CHAT_OUTPUT_TOKENS);
        // 構造化出力は使わない。
        assert!(body.get("output_config").is_none());
        assert!(body.get("thinking").is_none());
        let system = body["system"].as_array().unwrap();
        assert_eq!(system.len(), 2);
        assert_eq!(system[0]["text"], "指示と要約");
        assert!(system[0].get("cache_control").is_none());
        assert!(system[1]["text"].as_str().unwrap().contains("[0:01] 字幕"));
        assert_eq!(system[1]["cache_control"]["type"], "ephemeral");
        let roles: Vec<&str> = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["role"].as_str().unwrap())
            .collect();
        assert_eq!(roles, ["user", "assistant", "user"]);
        assert_eq!(body["messages"][2]["content"], "質問2");
    }

    #[test]
    fn chat_body_applies_effort_and_thinking_attempts() {
        let with_effort = ClaudeProvider::chat_request_body(
            &chat_request(Some("xhigh")),
            ThinkingAttempt::ModelDefault,
        );
        assert_eq!(with_effort["output_config"]["effort"], "xhigh");
        let disallowed = ClaudeProvider::chat_request_body(
            &chat_request(Some("minimal")),
            ThinkingAttempt::ModelDefault,
        );
        assert!(disallowed.get("output_config").is_none());
        let off = ClaudeProvider::chat_request_body(
            &chat_request(Some("max")),
            ThinkingAttempt::Disabled,
        );
        assert_eq!(off["thinking"]["type"], "disabled");
        let low = ClaudeProvider::chat_request_body(
            &chat_request(Some("max")),
            ThinkingAttempt::LowEffort,
        );
        assert_eq!(low["output_config"]["effort"], "low");
    }

    #[test]
    fn chat_validation_and_truncated_answers() {
        let mut bad_model = chat_request(None);
        bad_model.model = "../x".into();
        assert!(matches!(
            ClaudeProvider::validate_chat(&bad_model),
            Err(ProviderError::InvalidRequest(_))
        ));
        let mut ends_with_assistant = chat_request(None);
        ends_with_assistant.messages.pop();
        assert!(matches!(
            ClaudeProvider::validate_chat(&ends_with_assistant),
            Err(ProviderError::InvalidRequest(_))
        ));
        assert!(ClaudeProvider::validate_chat(&chat_request(None)).is_ok());
        assert_eq!(
            finalize_chat_text("途中まで".into(), Some("max_tokens")).unwrap(),
            "途中まで"
        );
        assert!(matches!(
            finalize_chat_text(String::new(), Some("max_tokens")),
            Err(ProviderError::InvalidResponse(_))
        ));
        assert!(matches!(
            finalize_chat_text("x".into(), Some("refusal")),
            Err(ProviderError::Remote(_))
        ));
    }

    #[test]
    fn chat_stream_reads_text_deltas() {
        let sse = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"x\"}}\n\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"答え\"}}\n\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"です\"}}\n\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n";
        let mut deltas = Vec::new();
        let (text, stop) =
            read_stream_state(sse.as_bytes(), &mut |delta| deltas.push(delta.to_string())).unwrap();
        assert_eq!(deltas, ["答え", "です"]);
        assert_eq!(
            finalize_chat_text(text, stop.as_deref()).unwrap(),
            "答えです"
        );
    }

    #[test]
    fn thinking_off_tries_each_supported_form() {
        assert_eq!(
            thinking_attempts(Reasoning::Default),
            vec![ThinkingAttempt::ModelDefault]
        );
        let attempts = thinking_attempts(Reasoning::Off);
        let req = request("claude-haiku-5-5");
        let bodies: Vec<_> = attempts
            .iter()
            .map(|attempt| ClaudeProvider::request_body(&req, *attempt))
            .collect();
        assert_eq!(bodies[0]["thinking"]["type"], "disabled");
        assert_eq!(bodies[1]["thinking"]["type"], "between_tools");
        assert_eq!(bodies[2]["output_config"]["effort"], "low");
        assert_eq!(bodies[2]["output_config"]["format"]["type"], "json_schema");
        assert!(rejects_thinking_setting(
            StatusCode::BAD_REQUEST,
            "thinking.type: 'disabled' is not supported for this model"
        ));
        assert!(!rejects_thinking_setting(
            StatusCode::BAD_REQUEST,
            "messages: too long"
        ));
        assert!(!rejects_thinking_setting(
            StatusCode::UNAUTHORIZED,
            "thinking"
        ));
    }

    #[test]
    fn truncated_and_refused_responses_are_errors() {
        assert!(matches!(
            finalize_text("{".into(), Some("max_tokens")),
            Err(ProviderError::InvalidResponse(_))
        ));
        assert!(matches!(
            finalize_text(String::new(), Some("refusal")),
            Err(ProviderError::Remote(_))
        ));
        assert!(matches!(
            finalize_text(" ".into(), Some("end_turn")),
            Err(ProviderError::InvalidResponse(_))
        ));
        assert_eq!(finalize_text("{}".into(), Some("end_turn")).unwrap(), "{}");
    }

    #[test]
    fn rejects_model_path_injection() {
        assert!(matches!(
            ClaudeProvider::validate_request(&request("../v1/other")),
            Err(ProviderError::InvalidRequest(_))
        ));
    }

    #[test]
    fn classifies_http_errors() {
        let body = r#"{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}"#;
        let message = parse_error_message(body).unwrap();
        assert_eq!(message, "slow down");
        assert_eq!(
            classify_status(StatusCode::TOO_MANY_REQUESTS, message).kind(),
            "rate-limit"
        );
        assert_eq!(
            classify_status(StatusCode::UNAUTHORIZED, "bad".into()).kind(),
            "authentication"
        );
        assert_eq!(
            classify_status(StatusCode::from_u16(529).unwrap(), "busy".into()).kind(),
            "provider"
        );
    }

    #[test]
    fn list_filters_retired_and_unstructured_models() {
        let page: ClaudeModelList = serde_json::from_str(r#"{
          "data": [
            {"type":"model","id":"claude-haiku-5-5","display_name":"Claude Haiku 5.5","lifecycle":"active",
             "capabilities":{"structured_outputs":{"supported":true},
               "effort":{"supported":true,"low":{"supported":true},"medium":{"supported":false},"high":{"supported":true}}}},
            {"type":"model","id":"claude-old-1","display_name":"Old","lifecycle":"retired"},
            {"type":"model","id":"claude-plain-1","display_name":"Plain",
             "capabilities":{"structured_outputs":{"supported":false}}},
            {"type":"model","id":"claude-legacy","display_name":""}
          ],
          "has_more": true, "first_id": "claude-haiku-5-5", "last_id": "claude-legacy"
        }"#).unwrap();
        assert!(page.has_more);
        assert_eq!(page.last_id.as_deref(), Some("claude-legacy"));
        let selected: Vec<_> = page
            .data
            .into_iter()
            .filter_map(ClaudeModel::for_summary)
            .collect();
        assert_eq!(
            selected,
            vec![
                ModelDescriptor {
                    id: "claude-haiku-5-5".into(),
                    display_name: "Claude Haiku 5.5".into(),
                    effort_levels: vec!["low".into(), "high".into()],
                },
                ModelDescriptor {
                    id: "claude-legacy".into(),
                    display_name: "claude-legacy".into(),
                    effort_levels: vec![],
                },
            ]
        );
    }

    /// 実APIでの確認用。利用枠を消費するため既定では実行しない。
    /// `YOUYAKU_CLAUDE_API_KEY=... cargo test --manifest-path native/Cargo.toml
    ///  -p youyaku-provider-claude -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_list_and_summarize() {
        let key = std::env::var("YOUYAKU_CLAUDE_API_KEY").expect("YOUYAKU_CLAUDE_API_KEY");
        let provider = ClaudeProvider::new().unwrap();
        let models = provider.list_models(&key).unwrap();
        assert!(!models.is_empty());
        let response = provider
            .summarize(
                &SummaryRequest {
                    model: DEFAULT_MODEL.into(),
                    prompt: "字幕を日本語で要約し、指定のJSONだけを返してください。".into(),
                    transcript: "[0:00] 今日はRustの所有権について説明します。\n[0:30] 値には所有者が一人だけいます。".into(),
                    reasoning: Reasoning::Off,
                    effort: None,
                },
                &key,
            )
            .unwrap();
        let parsed: Value = serde_json::from_str(&response.text).unwrap();
        assert!(parsed["summary"].is_string());
    }
}
