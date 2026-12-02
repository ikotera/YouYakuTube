//! Chrome Native Messaging用のYouYakuTube Local Companion。
//!
//! Chromeが必要時にこの実行ファイルを起動する。ローカルポートは開かず、
//! 4バイト長＋JSONの標準入出力だけで拡張機能と通信する。

use std::io::{self, Read, Write};

use serde_json::{Value, json};
use youyaku_core::{ProviderError, ProviderRegistry, Reasoning, SummaryRequest};
use youyaku_protocol::{DEFAULT_PROVIDER, HostRequest, PROTOCOL_VERSION, ProviderList};
use youyaku_provider_claude::ClaudeProvider;
use youyaku_provider_gemini::GeminiProvider;
use youyaku_secrets::{OsSecretStore, SecretStore};

const NATIVE_BUILD: &str = concat!("companion-", env!("CARGO_PKG_VERSION"));
const MAX_REQUEST_BYTES: usize = 64 * 1024 * 1024;

fn main() {
    if std::env::args().any(|argument| argument == "--version") {
        println!("YouYakuTube Local Companion {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if std::env::args().any(|argument| argument == "--self-test") {
        match create_registry() {
            Ok(registry) => {
                println!(
                    "{}",
                    serde_json::to_string(&ProviderList {
                        protocol_version: PROTOCOL_VERSION,
                        providers: registry.descriptors(),
                    })
                    .expect("provider list must serialize")
                );
            }
            Err(error) => {
                eprintln!("self-test failed: {error}");
                std::process::exit(1);
            }
        }
        return;
    }

    let registry = match create_registry() {
        Ok(registry) => registry,
        Err(error) => {
            eprintln!("failed to initialize provider registry: {error}");
            std::process::exit(1);
        }
    };
    let secrets = OsSecretStore;
    if let Err(error) =
        run_native_loop(io::stdin().lock(), io::stdout().lock(), &registry, &secrets)
    {
        // stdoutはChromeとのプロトコル専用であるため、診断は必ずstderrへ出す。
        eprintln!("native messaging stopped: {error}");
        std::process::exit(1);
    }
}

fn create_registry() -> Result<ProviderRegistry, ProviderError> {
    let mut registry = ProviderRegistry::default();
    registry.register(GeminiProvider::new()?);
    registry.register(ClaudeProvider::new()?);
    Ok(registry)
}

fn run_native_loop<R: Read, W: Write>(
    mut input: R,
    mut output: W,
    registry: &ProviderRegistry,
    secrets: &dyn SecretStore,
) -> Result<(), String> {
    while let Some(message) = read_message(&mut input)? {
        let request_id = message.request_id().map(str::to_owned);
        let response = handle_request(message, registry, secrets);
        write_message(
            &mut output,
            attach_metadata(response, request_id.as_deref()),
        )?;
    }
    Ok(())
}

fn handle_request(
    request: HostRequest,
    registry: &ProviderRegistry,
    secrets: &dyn SecretStore,
) -> Value {
    match request {
        HostRequest::Ping { .. } => json!({
            "ok": true,
            "protocolVersion": PROTOCOL_VERSION,
        }),
        HostRequest::ListProviders { .. } => json!({
            "ok": true,
            "protocolVersion": PROTOCOL_VERSION,
            "providers": registry.descriptors(),
        }),
        HostRequest::ListModels { provider, .. } => {
            let provider_id = provider.unwrap_or_else(|| DEFAULT_PROVIDER.into());
            let Some(provider) = registry.get(&provider_id) else {
                return failure(
                    "unsupported-provider",
                    format!("未対応のAIプロバイダーです: {provider_id}"),
                );
            };
            let credential = match secrets.get(&provider_id) {
                Ok(Some(value)) => value,
                Ok(None) => return failure("no-api-key", "APIキーが設定されていません".into()),
                Err(error) => return failure("credential-store", error.to_string()),
            };
            match provider.list_models(&credential) {
                Ok(models) => json!({ "ok": true, "provider": provider_id, "models": models }),
                Err(error) => failure(error.kind(), error.to_string()),
            }
        }
        HostRequest::GetStatus { provider, .. } => {
            let provider = provider.unwrap_or_else(|| DEFAULT_PROVIDER.into());
            match secrets.get(&provider) {
                Ok(value) => json!({
                    "ok": true,
                    "provider": provider,
                    "hasCredential": value.is_some(),
                    "hasApiKey": value.is_some(),
                    "keychainOk": true,
                }),
                Err(error) => failure("credential-store", error.to_string()),
            }
        }
        HostRequest::SetCredential {
            provider, api_key, ..
        } => {
            let provider = provider.unwrap_or_else(|| DEFAULT_PROVIDER.into());
            if registry.get(&provider).is_none() {
                return failure(
                    "unsupported-provider",
                    format!("未対応のAIプロバイダーです: {provider}"),
                );
            }
            let credential = api_key.trim();
            if credential.is_empty() {
                return failure("invalid-request", "APIキーが空です".into());
            }
            match secrets.set(&provider, credential) {
                Ok(()) => json!({ "ok": true, "provider": provider }),
                Err(error) => failure("credential-store", error.to_string()),
            }
        }
        HostRequest::DeleteCredential { provider, .. } => {
            let provider = provider.unwrap_or_else(|| DEFAULT_PROVIDER.into());
            match secrets.delete(&provider) {
                Ok(()) => json!({ "ok": true, "provider": provider }),
                Err(error) => failure("credential-store", error.to_string()),
            }
        }
        HostRequest::Summarize {
            provider,
            model,
            prompt,
            transcript,
            thinking,
            ..
        } => {
            let provider_id = provider.unwrap_or_else(|| DEFAULT_PROVIDER.into());
            let Some(provider) = registry.get(&provider_id) else {
                return failure(
                    "unsupported-provider",
                    format!("未対応のAIプロバイダーです: {provider_id}"),
                );
            };
            let credential = match secrets.get(&provider_id) {
                Ok(Some(value)) => value,
                Ok(None) => return failure("no-api-key", "APIキーが設定されていません".into()),
                Err(error) => return failure("credential-store", error.to_string()),
            };
            let summary_request = SummaryRequest {
                model,
                prompt,
                transcript,
                reasoning: Reasoning::from_setting(thinking.as_deref()),
            };
            match provider.summarize(&summary_request, &credential) {
                Ok(response) => json!({
                    "ok": true,
                    "provider": provider_id,
                    "model": summary_request.model,
                    "text": response.text,
                }),
                Err(error) => failure(error.kind(), error.to_string()),
            }
        }
        HostRequest::AppendLog { .. } => json!({ "ok": true, "count": 1 }),
        HostRequest::AppendLogs { entries, .. } => {
            // v2初期段階では秘密を含み得る永続ログを作らない。受理件数だけ返し、
            // 既存backgroundの要約経路をログ機能から独立させる。
            json!({ "ok": true, "count": entries.len() })
        }
        HostRequest::ClearLogFile { .. } => json!({ "ok": true }),
    }
}

fn failure(kind: &str, error: String) -> Value {
    json!({ "ok": false, "errorKind": kind, "error": error })
}

fn attach_metadata(mut response: Value, request_id: Option<&str>) -> Value {
    if let Some(object) = response.as_object_mut() {
        object.insert("nativeBuild".into(), json!(NATIVE_BUILD));
        object.insert("protocolVersion".into(), json!(PROTOCOL_VERSION));
        if let Some(request_id) = request_id {
            object.insert("requestId".into(), json!(request_id));
        }
    }
    response
}

fn read_message<R: Read>(input: &mut R) -> Result<Option<HostRequest>, String> {
    let mut length = [0_u8; 4];
    match input.read_exact(&mut length) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(format!("failed to read message length: {error}")),
    }
    let length = u32::from_le_bytes(length) as usize;
    if length == 0 || length > MAX_REQUEST_BYTES {
        return Err(format!("invalid message length: {length}"));
    }
    let mut payload = vec![0_u8; length];
    input
        .read_exact(&mut payload)
        .map_err(|error| format!("failed to read message body: {error}"))?;
    serde_json::from_slice(&payload)
        .map(Some)
        .map_err(|error| format!("invalid request JSON: {error}"))
}

fn write_message<W: Write>(output: &mut W, response: Value) -> Result<(), String> {
    let payload = serde_json::to_vec(&response)
        .map_err(|error| format!("failed to serialize response: {error}"))?;
    let length = u32::try_from(payload.len())
        .map_err(|_| "response is too large for native messaging".to_string())?;
    output
        .write_all(&length.to_le_bytes())
        .and_then(|()| output.write_all(&payload))
        .and_then(|()| output.flush())
        .map_err(|error| format!("failed to write response: {error}"))
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, sync::Mutex};

    use super::*;
    use youyaku_secrets::SecretStoreError;

    #[derive(Default)]
    struct MemorySecrets(Mutex<BTreeMap<String, String>>);

    impl SecretStore for MemorySecrets {
        fn set(&self, provider: &str, value: &str) -> Result<(), SecretStoreError> {
            self.0.lock().unwrap().insert(provider.into(), value.into());
            Ok(())
        }

        fn get(&self, provider: &str) -> Result<Option<String>, SecretStoreError> {
            Ok(self.0.lock().unwrap().get(provider).cloned())
        }

        fn delete(&self, provider: &str) -> Result<(), SecretStoreError> {
            self.0.lock().unwrap().remove(provider);
            Ok(())
        }
    }

    #[test]
    fn self_test_registry_lists_gemini_and_claude() {
        let registry = create_registry().unwrap();
        let ids: Vec<_> = registry
            .descriptors()
            .into_iter()
            .map(|descriptor| descriptor.id)
            .collect();
        assert!(ids.contains(&"gemini".to_string()));
        assert!(ids.contains(&"claude".to_string()));
    }

    #[test]
    fn credentials_are_stored_per_provider() {
        let registry = create_registry().unwrap();
        let secrets = MemorySecrets::default();
        let set = handle_request(
            HostRequest::SetCredential {
                provider: Some("claude".into()),
                api_key: "not-a-real-claude-key".into(),
                request_id: None,
            },
            &registry,
            &secrets,
        );
        assert_eq!(set["ok"], true);
        let gemini = handle_request(
            HostRequest::GetStatus {
                provider: Some("gemini".into()),
                request_id: None,
            },
            &registry,
            &secrets,
        );
        assert_eq!(gemini["hasCredential"], false);
        let claude = handle_request(
            HostRequest::GetStatus {
                provider: Some("claude".into()),
                request_id: None,
            },
            &registry,
            &secrets,
        );
        assert_eq!(claude["hasCredential"], true);
    }

    #[test]
    fn credential_round_trip_never_returns_secret() {
        let registry = create_registry().unwrap();
        let secrets = MemorySecrets::default();
        let set = handle_request(
            HostRequest::SetCredential {
                provider: Some("gemini".into()),
                api_key: "not-a-real-key".into(),
                request_id: None,
            },
            &registry,
            &secrets,
        );
        assert_eq!(set["ok"], true);

        let status = handle_request(
            HostRequest::GetStatus {
                provider: Some("gemini".into()),
                request_id: None,
            },
            &registry,
            &secrets,
        );
        assert_eq!(status["hasCredential"], true);
        assert!(!status.to_string().contains("not-a-real-key"));
    }

    #[test]
    fn native_framing_round_trip() {
        let request = br#"{"type":"ping","requestId":"r1"}"#;
        let mut framed = Vec::new();
        framed.extend_from_slice(&(request.len() as u32).to_le_bytes());
        framed.extend_from_slice(request);

        let parsed = read_message(&mut framed.as_slice()).unwrap().unwrap();
        assert_eq!(parsed.request_id(), Some("r1"));

        let mut output = Vec::new();
        write_message(&mut output, json!({"ok": true})).unwrap();
        let length = u32::from_le_bytes(output[0..4].try_into().unwrap()) as usize;
        assert_eq!(length, output.len() - 4);
    }
}
