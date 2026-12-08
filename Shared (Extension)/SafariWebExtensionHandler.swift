//
//  SafariWebExtensionHandler.swift
//  Shared (Extension)
//
//  拡張のネイティブ側。API キーをプロバイダー別に Keychain へ保管し、Gemini／Claude への
//  要約リクエストをネイティブから実行する。API キーは JS 側へ返さない。
//

import Foundation
import SafariServices
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import CoreText
import Security
import os.log

private let nativeBuild = "native-20261208-chat"
private let defaultAIProvider = "gemini"
private let defaultGeminiModel = "gemini-3.5-flash-lite"
private let claudeProvider = "claude"
private let defaultClaudeModel = "claude-haiku-5-5"
private let anthropicVersion = "2023-06-01"

/// 設定画面へ返すプロバイダー一覧。Rust Companionの`listProviders`と同じ形。
private let providerDescriptors: [[String: String]] = [
    [
        "id": claudeProvider,
        "displayName": "Anthropic Claude",
        "defaultModel": defaultClaudeModel,
        "credentialLabel": "Claude APIキー",
    ],
    [
        "id": defaultAIProvider,
        "displayName": "Google Gemini",
        "defaultModel": defaultGeminiModel,
        "credentialLabel": "Gemini APIキー",
    ],
]

/// v2ではメッセージにプロバイダーIDを含める。未指定のv1要求はGeminiとして扱う。
private func requestedProvider(_ message: [String: Any]) -> String {
    let value = (message["provider"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return value.isEmpty ? defaultAIProvider : value
}

private func isSupportedProvider(_ provider: String) -> Bool {
    provider == defaultAIProvider || provider == claudeProvider
}

/// エフォートの段階（2026-12-02 に実 API で受け付けを確認）。Rust の各プロバイダーと同じ。
private let geminiEffortLevels = ["minimal", "low", "medium", "high"]
private let claudeEffortLevels = ["low", "medium", "high", "xhigh", "max"]

/// 拡張から届いたエフォートを、許された段階だけに絞る。
private func allowedEffort(_ value: Any?, _ allowed: [String]) -> String? {
    guard let level = value as? String, allowed.contains(level) else { return nil }
    return level
}

/// モデル一覧の内部表現（effortLevels はカンマ区切り）を、設定画面へ返す形（配列）にする。
private func modelResponse(_ model: [String: String]) -> [String: Any] {
    var result: [String: Any] = model
    if let levels = model["effortLevels"] { result["effortLevels"] = levels.split(separator: ",").map(String.init) }
    return result
}

private func isSafeModelId(_ model: String) -> Bool {
    model.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil
}

/// チャットの会話に含める発言の最大件数・1件の最大文字数。Rustの`youyaku-core`と同じ値。
private let maxChatMessages = 20
private let maxChatMessageChars = 4_000

/// 拡張から届いた会話を整える。roleがuser/assistant以外のものと空のものを捨て、
/// 1件の長さと件数を制限し、先頭がassistantにならないようにする。
func sanitizedChatMessages(_ raw: Any?) -> [(role: String, content: String)] {
    var messages: [(role: String, content: String)] = []
    for item in (raw as? [Any]) ?? [] {
        guard let object = item as? [String: Any],
              let role = object["role"] as? String, role == "user" || role == "assistant",
              let content = (object["content"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !content.isEmpty else { continue }
        messages.append((role, String(content.prefix(maxChatMessageChars))))
    }
    if messages.count > maxChatMessages { messages.removeFirst(messages.count - maxChatMessages) }
    while messages.first?.role == "assistant" { messages.removeFirst() }
    return messages
}

// MARK: - Keychain（拡張自身のデフォルトアクセスグループを使用。App Group 不要）

enum KeychainStore {
    private static let account = "apiKey"

    /// Geminiはv1から使っている保存先を維持し、既存の利用者のキーを引き継ぐ。
    private static func service(for provider: String) -> String {
        provider == defaultAIProvider ? "com.youyakutube.gemini" : "com.youyakutube.\(provider)"
    }

    static func saveApiKey(_ key: String, provider: String) -> OSStatus {
        let service = service(for: provider)
        let data = Data(key.utf8)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)

        var attributes = query
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        return SecItemAdd(attributes as CFDictionary, nil)
    }

    static func loadApiKeyWithStatus(provider: String) -> (key: String?, status: OSStatus) {
        let service = service(for: provider)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return (nil, status) }
        return (String(data: data, encoding: .utf8), status)
    }

    static func loadApiKey(provider: String) -> String? {
        loadApiKeyWithStatus(provider: provider).key
    }

    static func deleteApiKey(provider: String) -> OSStatus {
        let service = service(for: provider)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        return SecItemDelete(query as CFDictionary)
    }
}

// MARK: - Gemini 日次上限サーキットブレーカー

/// RPD 超過後に同じモデルへ無駄な再送を行わないよう、次の太平洋時間午前0時まで保持する。
/// Gemini の日次上限は API キー単位ではなくプロジェクト・モデル単位なのでモデル別に保存する。
enum GeminiDailyQuotaStore {
    private static let defaultsKey = "geminiDailyQuotaBlockedUntilByModel"
    private static let lock = NSLock()

    static func blockedUntil(for model: String, now: Date = Date()) -> Date? {
        lock.lock()
        defer { lock.unlock() }
        var stored = UserDefaults.standard.dictionary(forKey: defaultsKey) as? [String: Double] ?? [:]
        guard let timestamp = stored[model] else { return nil }
        let date = Date(timeIntervalSince1970: timestamp)
        if date > now { return date }
        stored.removeValue(forKey: model)
        UserDefaults.standard.set(stored, forKey: defaultsKey)
        return nil
    }

    static func block(_ model: String, until date: Date) {
        lock.lock()
        defer { lock.unlock() }
        var stored = UserDefaults.standard.dictionary(forKey: defaultsKey) as? [String: Double] ?? [:]
        stored[model] = date.timeIntervalSince1970
        UserDefaults.standard.set(stored, forKey: defaultsKey)
    }

    static func nextPacificMidnight(after now: Date = Date()) -> Date {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Los_Angeles") ?? TimeZone(secondsFromGMT: -8 * 3600)!
        let startOfToday = calendar.startOfDay(for: now)
        return calendar.date(byAdding: .day, value: 1, to: startOfToday)
            ?? now.addingTimeInterval(24 * 60 * 60)
    }

    static func response(model: String, resetAt: Date) -> [String: Any] {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return [
            "ok": false,
            "errorKind": "daily-quota",
            "error": "Gemini daily request quota reached",
            "model": model,
            "retryAfter": max(1, Int(ceil(resetAt.timeIntervalSinceNow))),
            "quotaResetAt": formatter.string(from: resetAt),
        ]
    }
}

// MARK: - プロバイダー別リクエストゲート

/// 拡張プロセス全体で AI API への HTTP 呼び出しをプロバイダーごとに直列化する。
/// Gemini は選択モデルの上限が変わっても過剰送信しにくいよう、保守的な5秒間隔
/// （最大12 RPM）にする。Claude は有料枠で上限が高いため2秒間隔にする。
/// どちらも429のRetry-Afterを優先する。ログのイベント名は接頭辞で区別する。
final class ProviderRequestGate {
    static let gemini = ProviderRequestGate(label: "gemini", minimumIntervalSeconds: 5)
    static let claude = ProviderRequestGate(label: "claude", minimumIntervalSeconds: 2)

    let minimumIntervalSeconds: TimeInterval
    private let logPrefix: String

    private init(label: String, minimumIntervalSeconds: TimeInterval) {
        self.logPrefix = label
        self.minimumIntervalSeconds = minimumIntervalSeconds
        self.queue = DispatchQueue(label: "com.youyakutube.\(label)-request-gate")
    }

    private struct PendingRequest {
        let queuedAt: Date
        let model: String
        let operation: (Int) -> Void
        let reject: (Int, [String: Any]) -> Void
    }

    private let queue: DispatchQueue
    private var pending: [PendingRequest] = []
    private var logicalRequestRunning = false
    private var lastHTTPStartedAt: Date?
    private var cooldownUntil = Date.distantPast

    func enqueue(model: String, reject: @escaping (Int, [String: Any]) -> Void,
                 operation: @escaping (Int) -> Void) {
        let queuedAt = Date()
        queue.async {
            self.pending.append(PendingRequest(
                queuedAt: queuedAt,
                model: model,
                operation: operation,
                reject: reject
            ))
            DebugLogStore.record("\(self.logPrefix)-request-enqueued", details: [
                "queueDepth": self.pending.count,
                "minimumIntervalSeconds": Int(self.minimumIntervalSeconds),
            ])
            self.startNextLogicalRequestIfPossible()
        }
    }

    /// 5xx の再試行も新しい HTTP 呼び出しなので、同じ5秒ゲートを通す。
    func enqueueRetry(_ operation: @escaping () -> Void) {
        queue.async {
            guard self.logicalRequestRunning else { return }
            self.scheduleHTTPStart(kind: "retry", operation: operation)
        }
    }

    func finish(retryAfter: TimeInterval? = nil, blockedModel: String? = nil,
                blockedResponse: [String: Any]? = nil) {
        queue.async {
            if let retryAfter {
                let cooldown = max(retryAfter, self.minimumIntervalSeconds)
                let candidate = Date().addingTimeInterval(cooldown)
                if candidate > self.cooldownUntil {
                    self.cooldownUntil = candidate
                }
            }
            var rejected: [PendingRequest] = []
            if let blockedModel, let blockedResponse {
                rejected = self.pending.filter { $0.model == blockedModel }
                self.pending.removeAll { $0.model == blockedModel }
                for request in rejected {
                    let queueWaitMs = Int(Date().timeIntervalSince(request.queuedAt) * 1000)
                    request.reject(queueWaitMs, blockedResponse)
                }
            }
            self.logicalRequestRunning = false
            DebugLogStore.record("\(self.logPrefix)-request-finished", details: [
                "pendingCount": self.pending.count,
                "rejectedDailyQuotaCount": rejected.count,
                "cooldownSeconds": max(0, Int(self.cooldownUntil.timeIntervalSinceNow.rounded(.up))),
            ])
            self.startNextLogicalRequestIfPossible()
        }
    }

    private func startNextLogicalRequestIfPossible() {
        guard !logicalRequestRunning, !pending.isEmpty else { return }
        logicalRequestRunning = true
        let next = pending.removeFirst()
        scheduleHTTPStart(kind: "initial") {
            let queueWaitMs = Int(Date().timeIntervalSince(next.queuedAt) * 1000)
            next.operation(queueWaitMs)
        }
    }

    private func scheduleHTTPStart(kind: String, operation: @escaping () -> Void) {
        let now = Date()
        var earliest = cooldownUntil
        if let lastHTTPStartedAt {
            let intervalBoundary = lastHTTPStartedAt.addingTimeInterval(minimumIntervalSeconds)
            if intervalBoundary > earliest { earliest = intervalBoundary }
        }
        let delay = max(0, earliest.timeIntervalSince(now))
        DebugLogStore.record("\(self.logPrefix)-http-scheduled", details: [
            "kind": kind,
            "delayMs": Int(delay * 1000),
            "minimumIntervalSeconds": Int(self.minimumIntervalSeconds),
        ])
        queue.asyncAfter(deadline: .now() + delay) {
            self.lastHTTPStartedAt = Date()
            DebugLogStore.record("\(self.logPrefix)-http-dispatched", details: ["kind": kind])
            operation()
        }
    }
}

// MARK: - Gemini クライアント

/// Googleのmodels.listを保存済みキーで呼び、要約用のテキスト生成モデルだけを返す。
/// ポップアップへはモデルの名前だけを返し、APIキーを露出させない。
enum GeminiModelCatalog {
    static func list(apiKey: String, completion: @escaping ([String: Any]) -> Void) {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 12
        config.timeoutIntervalForResource = 20
        let session = URLSession(configuration: config)
        fetch(session: session, apiKey: apiKey, pageToken: nil, collected: [], remainingPages: 10,
              completion: completion)
    }

    private static func fetch(session: URLSession, apiKey: String, pageToken: String?,
                              collected: [[String: String]], remainingPages: Int,
                              completion: @escaping ([String: Any]) -> Void) {
        guard remainingPages > 0 else {
            completion(["ok": false, "errorKind": "invalid-response", "error": "モデル一覧のページ数が上限を超えました"])
            return
        }
        var components = URLComponents(string: "https://generativelanguage.googleapis.com/v1beta/models")!
        components.queryItems = [URLQueryItem(name: "pageSize", value: "1000")]
        if let pageToken {
            components.queryItems?.append(URLQueryItem(name: "pageToken", value: pageToken))
        }
        var request = URLRequest(url: components.url!)
        request.setValue(apiKey, forHTTPHeaderField: "x-goog-api-key")
        session.dataTask(with: request) { data, response, error in
            if let error {
                completion(["ok": false, "errorKind": "network", "error": error.localizedDescription])
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200, let data,
                  let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let entries = root["models"] as? [[String: Any]] else {
                let kind = (status == 401 || status == 403) ? "authentication" : (status == 429 ? "rate-limit" : "api-error")
                completion(["ok": false, "errorKind": kind, "error": "モデル一覧の取得に失敗しました（HTTP \(status)）"])
                return
            }
            let selected = entries.compactMap { entry -> [String: String]? in
                guard let name = entry["name"] as? String, name.hasPrefix("models/") else { return nil }
                let id = String(name.dropFirst("models/".count))
                let methods = entry["supportedGenerationMethods"] as? [String] ?? []
                guard id.hasPrefix("gemini-"), methods.contains("generateContent"),
                      id.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil,
                      !["-image", "-tts", "-audio", "-embedding"].contains(where: id.contains) else { return nil }
                let displayName = (entry["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                var model = ["id": id, "displayName": displayName?.isEmpty == false ? displayName! : id]
                // 思考に対応するモデルだけエフォート（thinkingLevel）を選べる。
                if (entry["thinking"] as? Bool) == true { model["effortLevels"] = geminiEffortLevels.joined(separator: ",") }
                return model
            }
            let all = collected + selected
            if let next = root["nextPageToken"] as? String, !next.isEmpty {
                fetch(session: session, apiKey: apiKey, pageToken: next, collected: all,
                      remainingPages: remainingPages - 1, completion: completion)
            } else {
                var unique: [String: [String: String]] = [:]
                for model in all { unique[model["id"]!] = model }
                completion(["ok": true, "provider": defaultAIProvider,
                            "models": unique.values.sorted { $0["id"]! < $1["id"]! }.map(modelResponse)])
            }
        }.resume()
    }
}

struct GeminiClient {
    let apiKey: String

    private static let maxRetries = 2
    private static let requestTimeout: TimeInterval = 180

    /// DOM から取得済みの字幕だけを Gemini へ送る。
    /// YouTube URL をモデルに解析させる経路は成功率とレート効率が低いため持たない。
    func summarize(model: String, prompt: String, transcript: String, effort: String? = nil,
                   completion: @escaping ([String: Any]) -> Void) {
        let trimmedTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedTranscript.isEmpty {
            completion(["ok": false, "errorKind": "caption-unavailable", "error": "caption transcript is required"])
            return
        }

        if let resetAt = GeminiDailyQuotaStore.blockedUntil(for: model) {
            let response = GeminiDailyQuotaStore.response(model: model, resetAt: resetAt)
            DebugLogStore.record("gemini-daily-quota-blocked", details: [
                "model": model,
                "retryAfter": response["retryAfter"] ?? 0,
                "quotaResetAt": response["quotaResetAt"] ?? "",
            ])
            completion(response)
            return
        }

        let body = Self.generateContentBody(prompt: prompt, transcript: trimmedTranscript,
                                            effort: allowedEffort(effort, geminiEffortLevels))
        guard let httpBody = try? JSONSerialization.data(withJSONObject: body) else {
            completion(["ok": false, "errorKind": "unknown", "error": "encode failed"])
            return
        }
        dispatch(httpBody: httpBody, model: model, completion: completion)
    }

    /// 動画についての質問に答える。要約と同じ送信間隔のゲートを通す。JSON出力は指定せず、
    /// 普通の文章で答えさせる（Gemini は一括の応答。途中経過は返さない）。
    func chat(model: String, system: String, transcript: String, messages: [(role: String, content: String)],
              effort: String? = nil, completion: @escaping ([String: Any]) -> Void) {
        let trimmedTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTranscript.isEmpty, messages.last?.role == "user" else {
            completion(["ok": false, "errorKind": "invalid-request", "error": "字幕または質問が空です"])
            return
        }
        guard isSafeModelId(model) else {
            completion(["ok": false, "errorKind": "invalid-request", "error": "モデル名に使用できない文字があります"])
            return
        }
        if let resetAt = GeminiDailyQuotaStore.blockedUntil(for: model) {
            completion(GeminiDailyQuotaStore.response(model: model, resetAt: resetAt))
            return
        }
        let body = Self.chatBody(system: system, transcript: trimmedTranscript, messages: messages,
                                 effort: allowedEffort(effort, geminiEffortLevels))
        guard let httpBody = try? JSONSerialization.data(withJSONObject: body) else {
            completion(["ok": false, "errorKind": "unknown", "error": "encode failed"])
            return
        }
        dispatch(httpBody: httpBody, model: model, completion: completion)
    }

    static func chatBody(system: String, transcript: String, messages: [(role: String, content: String)],
                         effort: String?) -> [String: Any] {
        var body: [String: Any] = [
            "systemInstruction": ["parts": [["text": "\(system)\n\n## 字幕（時刻付き）\n\(transcript)"]]],
            "contents": messages.map { message -> [String: Any] in
                ["role": message.role == "assistant" ? "model" : "user", "parts": [["text": message.content]]]
            },
        ]
        if let effort { body["generationConfig"] = ["thinkingConfig": ["thinkingLevel": effort]] }
        return body
    }

    private func dispatch(httpBody: Data, model: String, completion: @escaping ([String: Any]) -> Void) {
        var request = URLRequest(url: Self.generateContentEndpoint(model: model))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(apiKey, forHTTPHeaderField: "x-goog-api-key")
        request.httpBody = httpBody

        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = Self.requestTimeout
        config.timeoutIntervalForResource = Self.requestTimeout
        let session = URLSession(configuration: config)
        ProviderRequestGate.gemini.enqueue(model: model, reject: { queueWaitMs, blockedResponse in
            var result = blockedResponse
            result["queueWaitMs"] = queueWaitMs
            completion(result)
        }) { queueWaitMs in
            let startedAt = Date()
            self.send(session: session, request: request, model: model, attempt: 0) { result in
                var result = result
                result["apiDurationMs"] = Int(Date().timeIntervalSince(startedAt) * 1000)
                result["queueWaitMs"] = queueWaitMs
                let errorKind = result["errorKind"] as? String ?? ""
                let retryAfter = errorKind == "rate-limit"
                    ? TimeInterval(result["retryAfter"] as? Int ?? Int(ProviderRequestGate.gemini.minimumIntervalSeconds))
                    : nil
                if errorKind == "daily-quota" {
                    ProviderRequestGate.gemini.finish(blockedModel: model, blockedResponse: result)
                } else {
                    ProviderRequestGate.gemini.finish(retryAfter: retryAfter)
                }
                completion(result)
            }
        }
    }

    private static func generateContentEndpoint(model: String) -> URL {
        let normalized = model.hasPrefix("models/") ? String(model.dropFirst("models/".count)) : model
        let escapedModel = normalized.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? normalized
        return URL(string: "https://generativelanguage.googleapis.com/v1beta/models/\(escapedModel):generateContent")!
    }

    private static func generateContentBody(prompt: String, transcript: String, effort: String?) -> [String: Any] {
        var generationConfig: [String: Any] = ["responseMimeType": "application/json"]
        if let effort { generationConfig["thinkingConfig"] = ["thinkingLevel": effort] }
        return [
            "contents": [[
                "role": "user",
                "parts": [[
                    "text": "\(prompt)\n\n字幕テキスト:\n\(transcript)"
                ]]
            ]],
            // 表示側は summary/key_points/conclusion を JSON として読むため、
            // プロンプトの指示に加え API 側でも JSON 出力を指定する。
            "generationConfig": generationConfig,
        ]
    }

    private func send(session: URLSession, request: URLRequest, model: String, attempt: Int,
                      completion: @escaping ([String: Any]) -> Void) {
        let task = session.dataTask(with: request) { data, response, error in
            if let error = error {
                DebugLogStore.record("gemini-network-error", details: [
                    "attempt": attempt,
                    "willRetry": attempt < Self.maxRetries,
                    "error": error.localizedDescription,
                ])
                if attempt < Self.maxRetries {
                    Self.retry(session: session, request: request, model: model, attempt: attempt,
                               completion: completion, client: self)
                    return
                }
                completion(["ok": false, "errorKind": "network", "error": error.localizedDescription])
                return
            }

            let httpResponse = response as? HTTPURLResponse
            let status = httpResponse?.statusCode ?? 0
            let bodyText = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            DebugLogStore.record("gemini-http", details: ["status": status, "attempt": attempt])

            if status == 200, let data = data {
                if let text = Self.extractText(from: data) {
                    completion(["ok": true, "text": text])
                } else {
                    completion(["ok": false, "errorKind": "unknown",
                                "error": Self.diagnosticMessage(from: data), "raw": Self.redacted(bodyText)])
                }
                return
            }

            if status == 429 {
                let bodyRetry = Self.retryDelaySeconds(from: bodyText)
                let headerRetry = Self.retryAfterSeconds(from: httpResponse)
                let quotaDiagnostics = Self.quotaDiagnostics(from: bodyText)
                let dailyQuota = Self.isDailyQuota(quotaDiagnostics)
                let resetAt = dailyQuota ? GeminiDailyQuotaStore.nextPacificMidnight() : nil
                var resp: [String: Any]
                if let resetAt {
                    GeminiDailyQuotaStore.block(model, until: resetAt)
                    resp = GeminiDailyQuotaStore.response(model: model, resetAt: resetAt)
                } else {
                    let retry = [bodyRetry, headerRetry].compactMap { $0 }.max()
                        ?? Int(ProviderRequestGate.gemini.minimumIntervalSeconds)
                    resp = [
                        "ok": false,
                        "errorKind": "rate-limit",
                        "error": Self.errorMessage(from: bodyText) ?? "Gemini rate limit",
                        "retryAfter": retry,
                    ]
                }
                resp["httpStatus"] = status
                if !quotaDiagnostics.isEmpty { resp["quotaDiagnostics"] = quotaDiagnostics }
                DebugLogStore.record("gemini-rate-limit", details: [
                    "errorKind": resp["errorKind"] ?? "rate-limit",
                    "retryAfter": resp["retryAfter"] ?? 0,
                    "quotaResetAt": resp["quotaResetAt"] ?? "",
                    "quotaDiagnostics": quotaDiagnostics,
                ])
                completion(resp)
                return
            }

            if (500...599).contains(status), attempt < Self.maxRetries {
                Self.retry(session: session, request: request, model: model, attempt: attempt,
                           completion: completion, client: self)
                return
            }

            let message = Self.errorMessage(from: bodyText) ?? "HTTP \(status)"
            completion(["ok": false, "errorKind": "api-error", "error": message,
                        "httpStatus": status, "raw": Self.redacted(bodyText)])
        }
        task.resume()
    }

    private static func retry(session: URLSession, request: URLRequest, model: String, attempt: Int,
                              completion: @escaping ([String: Any]) -> Void, client: GeminiClient) {
        ProviderRequestGate.gemini.enqueueRetry {
            client.send(session: session, request: request, model: model, attempt: attempt + 1, completion: completion)
        }
    }

    /// generateContent の candidates[0].content.parts[].text を連結する。
    private static func extractText(from data: Data) -> String? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }

        guard let candidates = root["candidates"] as? [[String: Any]],
              let first = candidates.first,
              let content = first["content"] as? [String: Any],
              let parts = content["parts"] as? [[String: Any]] else {
            return nil
        }
        let text = parts.compactMap { $0["text"] as? String }.joined()
        return text.isEmpty ? nil : text
    }

    private static func diagnosticMessage(from data: Data) -> String {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return "Gemini response did not contain output text"
        }

        var parts: [String] = []
        if let candidates = root["candidates"] as? [[String: Any]],
           let finishReason = candidates.first?["finishReason"] as? String {
            parts.append("finish=\(finishReason)")
        }
        if let promptFeedback = root["promptFeedback"] as? [String: Any],
           let blockReason = promptFeedback["blockReason"] as? String {
            parts.append("blocked=\(blockReason)")
        }

        return parts.isEmpty ? "Gemini response did not contain output text" : parts.joined(separator: " / ")
    }

    private static func errorMessage(from body: String) -> String? {
        guard let data = body.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return body.isEmpty ? nil : redacted(body)
        }
        if let error = root["error"] as? [String: Any] {
            if let message = error["message"] as? String { return message }
            if let status = error["status"] as? String { return status }
        }
        if let message = root["message"] as? String { return message }
        return nil
    }

    private static func redacted(_ body: String) -> String {
        String(body.prefix(1200))
    }

    private static func retryDelaySeconds(from body: String) -> Int? {
        guard let data = body.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let error = root["error"] as? [String: Any],
              let details = error["details"] as? [[String: Any]] else { return nil }
        for detail in details {
            guard let retryDelay = detail["retryDelay"] as? String else { continue }
            let numeric = retryDelay.prefix { $0.isNumber || $0 == "." }
            if let seconds = Double(numeric) { return Int(ceil(seconds)) }
        }
        return nil
    }

    static func retryAfterSeconds(from response: HTTPURLResponse?) -> Int? {
        let headerValue = response?.allHeaderFields.first(where: { key, _ in
            String(describing: key).caseInsensitiveCompare("Retry-After") == .orderedSame
        })?.value
        guard let value = headerValue.map({ String(describing: $0) })?
            .trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
        if let seconds = Double(value) { return max(0, Int(ceil(seconds))) }

        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "EEE',' dd MMM yyyy HH':'mm':'ss z"
        guard let date = formatter.date(from: value) else { return nil }
        return max(0, Int(ceil(date.timeIntervalSinceNow)))
    }

    /// Google RPC の QuotaFailure から、API キーやプロジェクト ID を含まない項目だけを抽出する。
    private static func quotaDiagnostics(from body: String) -> [[String: Any]] {
        guard let data = body.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let error = root["error"] as? [String: Any],
              let details = error["details"] as? [[String: Any]] else { return [] }

        var diagnostics: [[String: Any]] = []
        for detail in details {
            guard let violations = detail["violations"] as? [[String: Any]] else { continue }
            for violation in violations {
                var safe: [String: Any] = [:]
                if let metric = violation["quotaMetric"] as? String { safe["quotaMetric"] = metric }
                if let quotaId = violation["quotaId"] as? String { safe["quotaId"] = quotaId }
                if let quotaValue = violation["quotaValue"] { safe["quotaValue"] = quotaValue }
                if let dimensions = violation["quotaDimensions"] as? [String: Any] {
                    var safeDimensions: [String: Any] = [:]
                    for key in ["model", "location"] {
                        if let value = dimensions[key] { safeDimensions[key] = value }
                    }
                    if !safeDimensions.isEmpty { safe["dimensions"] = safeDimensions }
                }
                if !safe.isEmpty { diagnostics.append(safe) }
            }
        }
        return diagnostics
    }

    private static func isDailyQuota(_ diagnostics: [[String: Any]]) -> Bool {
        diagnostics.contains { item in
            let quotaId = (item["quotaId"] as? String ?? "").lowercased()
            let quotaMetric = (item["quotaMetric"] as? String ?? "").lowercased()
            return quotaId.contains("perday") || quotaId.contains("per_day")
                || quotaMetric.contains("perday") || quotaMetric.contains("per_day")
                || quotaId.contains("daily") || quotaMetric.contains("daily")
        }
    }
}

// MARK: - Claude クライアント

/// Anthropic の models.list を保存済みキーで呼び、構造化出力に対応する要約用モデルだけを返す。
/// 仕様は 2026-12-02 時点の公式ドキュメントで確認した（新しいモデルから順に返る）。
enum ClaudeModelCatalog {
    static func list(apiKey: String, completion: @escaping ([String: Any]) -> Void) {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 12
        config.timeoutIntervalForResource = 20
        let session = URLSession(configuration: config)
        fetch(session: session, apiKey: apiKey, afterId: nil, collected: [], remainingPages: 10,
              completion: completion)
    }

    private static func fetch(session: URLSession, apiKey: String, afterId: String?,
                              collected: [[String: String]], remainingPages: Int,
                              completion: @escaping ([String: Any]) -> Void) {
        guard remainingPages > 0 else {
            completion(["ok": false, "errorKind": "invalid-response", "error": "モデル一覧のページ数が上限を超えました"])
            return
        }
        var components = URLComponents(string: "https://api.anthropic.com/v1/models")!
        components.queryItems = [URLQueryItem(name: "limit", value: "1000")]
        if let afterId {
            components.queryItems?.append(URLQueryItem(name: "after_id", value: afterId))
        }
        var request = URLRequest(url: components.url!)
        request.setValue(apiKey, forHTTPHeaderField: "x-api-key")
        request.setValue(anthropicVersion, forHTTPHeaderField: "anthropic-version")
        session.dataTask(with: request) { data, response, error in
            if let error {
                completion(["ok": false, "errorKind": "network", "error": error.localizedDescription])
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let bodyText = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            guard status == 200, let data,
                  let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let entries = root["data"] as? [[String: Any]] else {
                let kind = (status == 401 || status == 403) ? "authentication" : (status == 429 ? "rate-limit" : "api-error")
                let detail = ClaudeClient.errorMessage(from: bodyText).map { "：\($0)" } ?? ""
                completion(["ok": false, "errorKind": kind, "error": "モデル一覧の取得に失敗しました（HTTP \(status)）\(detail)"])
                return
            }
            let selected = entries.compactMap { entry -> [String: String]? in
                guard let id = entry["id"] as? String, id.hasPrefix("claude-"), isSafeModelId(id) else { return nil }
                if (entry["lifecycle"] as? String) == "retired" { return nil }
                // 要約は構造化出力を使うため、非対応と明示されたモデルは除外する。
                if let capabilities = entry["capabilities"] as? [String: Any],
                   let structured = capabilities["structured_outputs"] as? [String: Any],
                   let supported = structured["supported"] as? Bool, !supported { return nil }
                let displayName = (entry["display_name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                var model = ["id": id, "displayName": displayName?.isEmpty == false ? displayName! : id]
                // capabilities.effort の各段階のうち supported のものを、弱い順に返す。
                if let effort = (entry["capabilities"] as? [String: Any])?["effort"] as? [String: Any],
                   (effort["supported"] as? Bool) == true {
                    let levels = claudeEffortLevels.filter { ((effort[$0] as? [String: Any])?["supported"] as? Bool) == true }
                    if !levels.isEmpty { model["effortLevels"] = levels.joined(separator: ",") }
                }
                return model
            }
            var all = collected
            for model in selected where !all.contains(where: { $0["id"] == model["id"] }) {
                all.append(model)
            }
            if (root["has_more"] as? Bool) == true, let lastId = root["last_id"] as? String, !lastId.isEmpty {
                fetch(session: session, apiKey: apiKey, afterId: lastId, collected: all,
                      remainingPages: remainingPages - 1, completion: completion)
            } else {
                completion(["ok": true, "provider": claudeProvider, "models": all.map(modelResponse)])
            }
        }.resume()
    }
}

struct ClaudeClient {
    let apiKey: String
    /// trueのとき、停止理由`max_tokens`でも読める所までを返す（チャット用。要約は壊れたJSONになるため失敗にする）。
    var chatMode = false

    private static let maxRetries = 2
    /// 受信が途切れたとみなす時間と、1回の要求全体の上限。background.jsの期限（450秒）より短い。
    private static let requestTimeout: TimeInterval = 300
    /// 要約本文は最大20,000文字。JSON記号と思考分を含めても収まる上限にする。
    private static let maxOutputTokens = 32_000

    /// 思考を止める指定の候補。モデルにより受け付ける値が違う（2026-12-02 時点:
    /// Haiku 5.5 は`disabled`、Sonnet 5.5 は`between_tools`だけ）。どちらも拒否されたら
    /// `effort: low`にする。Rustのyouyaku-provider-claudeと同じ順序。
    enum ThinkingAttempt {
        case modelDefault, disabled, betweenTools, lowEffort
    }

    static func thinkingAttempts(off: Bool) -> [ThinkingAttempt] {
        off ? [.disabled, .betweenTools, .lowEffort] : [.modelDefault]
    }

    /// 常にストリーミング（SSE）で受け取る。`onText`には生成途中の本文全体を渡す。
    func summarize(model: String, prompt: String, transcript: String, thinkingOff: Bool = false,
                   effort: String? = nil, onText: ((String) -> Void)? = nil,
                   completion: @escaping ([String: Any]) -> Void) {
        let trimmedTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedTranscript.isEmpty {
            completion(["ok": false, "errorKind": "caption-unavailable", "error": "caption transcript is required"])
            return
        }
        guard isSafeModelId(model) else {
            completion(["ok": false, "errorKind": "invalid-request", "error": "モデル名に使用できない文字があります"])
            return
        }
        var requests: [URLRequest] = []
        for attempt in Self.thinkingAttempts(off: thinkingOff) {
            guard let httpBody = Self.requestBody(model: model, prompt: prompt, transcript: trimmedTranscript,
                                                  thinking: attempt,
                                                  effort: allowedEffort(effort, claudeEffortLevels)) else {
                completion(["ok": false, "errorKind": "unknown", "error": "encode failed"])
                return
            }
            var request = URLRequest(url: URL(string: "https://api.anthropic.com/v1/messages")!)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(apiKey, forHTTPHeaderField: "x-api-key")
            request.setValue(anthropicVersion, forHTTPHeaderField: "anthropic-version")
            request.httpBody = httpBody
            requests.append(request)
        }

        ProviderRequestGate.claude.enqueue(model: model, reject: { queueWaitMs, blockedResponse in
            var result = blockedResponse
            result["queueWaitMs"] = queueWaitMs
            completion(result)
        }) { queueWaitMs in
            let startedAt = Date()
            var firstTextMs: Int?
            let timedOnText: (String) -> Void = { text in
                if firstTextMs == nil { firstTextMs = Int(Date().timeIntervalSince(startedAt) * 1000) }
                onText?(text)
            }
            self.sendTryingThinking(requests: requests, index: 0, onText: timedOnText) { result in
                var result = result
                result["apiDurationMs"] = Int(Date().timeIntervalSince(startedAt) * 1000)
                if let firstTextMs { result["firstTextMs"] = firstTextMs }
                result["queueWaitMs"] = queueWaitMs
                let retryAfter = (result["errorKind"] as? String) == "rate-limit"
                    ? TimeInterval(result["retryAfter"] as? Int ?? Int(ProviderRequestGate.claude.minimumIntervalSeconds))
                    : nil
                ProviderRequestGate.claude.finish(retryAfter: retryAfter)
                completion(result)
            }
        }
    }

    /// チャットの回答の上限。思考の分を含めても収まる大きさにする（Rustと同じ）。
    private static let maxChatOutputTokens = 16_000

    /// 動画についての質問に答える（Messages APIの複数ターン、SSE）。systemに指示と字幕を別ブロックで入れ、
    /// 字幕の末尾に`cache_control`を付けてプロンプトキャッシュを効かせる。
    func chat(model: String, system: String, transcript: String, messages: [(role: String, content: String)],
              thinkingOff: Bool = false, effort: String? = nil, onText: ((String) -> Void)? = nil,
              completion: @escaping ([String: Any]) -> Void) {
        let trimmedTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTranscript.isEmpty, messages.last?.role == "user" else {
            completion(["ok": false, "errorKind": "invalid-request", "error": "字幕または質問が空です"])
            return
        }
        guard isSafeModelId(model) else {
            completion(["ok": false, "errorKind": "invalid-request", "error": "モデル名に使用できない文字があります"])
            return
        }
        let chatClient: ClaudeClient = {
            var client = self
            client.chatMode = true
            return client
        }()
        var requests: [URLRequest] = []
        for attempt in Self.thinkingAttempts(off: thinkingOff) {
            let body = Self.chatRequestBody(model: model, system: system, transcript: trimmedTranscript,
                                            messages: messages, thinking: attempt,
                                            effort: allowedEffort(effort, claudeEffortLevels))
            guard let httpBody = try? JSONSerialization.data(withJSONObject: body) else {
                completion(["ok": false, "errorKind": "unknown", "error": "encode failed"])
                return
            }
            var request = URLRequest(url: URL(string: "https://api.anthropic.com/v1/messages")!)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(apiKey, forHTTPHeaderField: "x-api-key")
            request.setValue(anthropicVersion, forHTTPHeaderField: "anthropic-version")
            request.httpBody = httpBody
            requests.append(request)
        }
        ProviderRequestGate.claude.enqueue(model: model, reject: { queueWaitMs, blockedResponse in
            var result = blockedResponse
            result["queueWaitMs"] = queueWaitMs
            completion(result)
        }) { queueWaitMs in
            let startedAt = Date()
            var firstTextMs: Int?
            let timedOnText: (String) -> Void = { text in
                if firstTextMs == nil { firstTextMs = Int(Date().timeIntervalSince(startedAt) * 1000) }
                onText?(text)
            }
            chatClient.sendTryingThinking(requests: requests, index: 0, onText: timedOnText) { result in
                var result = result
                result["apiDurationMs"] = Int(Date().timeIntervalSince(startedAt) * 1000)
                if let firstTextMs { result["firstTextMs"] = firstTextMs }
                result["queueWaitMs"] = queueWaitMs
                let retryAfter = (result["errorKind"] as? String) == "rate-limit"
                    ? TimeInterval(result["retryAfter"] as? Int ?? Int(ProviderRequestGate.claude.minimumIntervalSeconds))
                    : nil
                ProviderRequestGate.claude.finish(retryAfter: retryAfter)
                completion(result)
            }
        }
    }

    static func chatRequestBody(model: String, system: String, transcript: String,
                                messages: [(role: String, content: String)], thinking: ThinkingAttempt,
                                effort: String?) -> [String: Any] {
        var body: [String: Any] = [
            "model": model,
            "max_tokens": maxChatOutputTokens,
            "stream": true,
            "system": [
                ["type": "text", "text": system],
                ["type": "text", "text": "## 字幕（時刻付き）\n\(transcript)", "cache_control": ["type": "ephemeral"]],
            ],
            "messages": messages.map { ["role": $0.role, "content": $0.content] },
        ]
        // 構造化出力は使わない。エフォートは利用者の指定、思考を止められないモデルの代わりの low が優先。
        switch thinking {
        case .disabled: body["thinking"] = ["type": "disabled"]
        case .betweenTools: body["thinking"] = ["type": "between_tools"]
        case .modelDefault, .lowEffort: break
        }
        if let level = thinking == .lowEffort ? "low" : effort { body["output_config"] = ["effort": level] }
        return body
    }

    /// background.jsのbuildPromptが指示するJSON構造と同じ形（Rustのyouyaku-provider-claudeとも揃える）。
    /// 構造化出力はスキーマのキー順に書かれ、途中表示で概要を先に出したいので、キー順を保てない
    /// JSONSerializationを使わず文字列で持つ。
    private static let summarySchemaJSON = #"{"type":"object","properties":{"summary":{"type":"string"},"key_points":{"type":"array","items":{"type":"object","properties":{"timestamp":{"type":"string"},"title":{"type":"string"},"point":{"type":"string"}},"required":["timestamp","title","point"],"additionalProperties":false}},"conclusion":{"type":"string"},"other_conclusions":{"type":"array","items":{"type":"string"}},"suggested_questions":{"type":"array","items":{"type":"string"}},"source_mode":{"type":"string"}},"required":["summary","key_points","conclusion","other_conclusions","suggested_questions","source_mode"],"additionalProperties":false}"#
    private static let outputConfigPlaceholder = "__YOUYAKU_OUTPUT_CONFIG__"

    static func requestBody(model: String, prompt: String, transcript: String,
                            thinking: ThinkingAttempt, effort: String? = nil) -> Data? {
        var body: [String: Any] = [
            "model": model,
            "max_tokens": maxOutputTokens,
            "stream": true,
            "messages": [[
                "role": "user",
                "content": "\(prompt)\n\n## 字幕\n\(transcript)",
            ]],
            "output_config": outputConfigPlaceholder,
        ]
        switch thinking {
        case .disabled: body["thinking"] = ["type": "disabled"]
        case .betweenTools: body["thinking"] = ["type": "between_tools"]
        case .modelDefault, .lowEffort: break
        }
        guard let data = try? JSONSerialization.data(withJSONObject: body),
              let text = String(data: data, encoding: .utf8) else { return nil }
        // 構造化出力でコードフェンスや前置きの混入を防ぐ。
        // 思考を止められないモデルの代わりの low が、利用者のエフォート指定より優先する。
        let level = thinking == .lowEffort ? "low" : effort
        let effortJSON = level.map { #","effort":""# + $0 + "\"" } ?? ""
        let outputConfig = #"{"format":{"type":"json_schema","schema":"# + summarySchemaJSON + "}" + effortJSON + "}"
        return text.replacingOccurrences(of: "\"\(outputConfigPlaceholder)\"", with: outputConfig)
            .data(using: .utf8)
    }

    /// モデルが受け付けない思考の指定は400で即座に返るため、次の候補で送り直す。
    private func sendTryingThinking(requests: [URLRequest], index: Int, onText: @escaping (String) -> Void,
                                    completion: @escaping ([String: Any]) -> Void) {
        send(request: requests[index], attempt: 0, onText: onText) { result in
            let status = result["httpStatus"] as? Int ?? 0
            let message = (result["error"] as? String ?? "").lowercased()
            if status == 400, index + 1 < requests.count,
               message.contains("thinking") || message.contains("effort") {
                DebugLogStore.record("claude-thinking-fallback", details: ["from": index, "to": index + 1])
                self.sendTryingThinking(requests: requests, index: index + 1, onText: onText,
                                        completion: completion)
                return
            }
            completion(result)
        }
    }

    private func send(request: URLRequest, attempt: Int, onText: @escaping (String) -> Void,
                      completion: @escaping ([String: Any]) -> Void) {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = Self.requestTimeout
        config.timeoutIntervalForResource = Self.requestTimeout
        let receiver = ClaudeStreamReceiver(onText: onText) { outcome in
            self.handle(outcome, request: request, attempt: attempt, onText: onText, completion: completion)
        }
        // 受信側はセッションが強参照で保持し、完了時にfinishTasksAndInvalidateで解放する。
        let session = URLSession(configuration: config, delegate: receiver, delegateQueue: nil)
        session.dataTask(with: request).resume()
    }

    private func handle(_ outcome: ClaudeStreamReceiver.Outcome, request: URLRequest, attempt: Int,
                        onText: @escaping (String) -> Void, completion: @escaping ([String: Any]) -> Void) {
        if let error = outcome.error {
            DebugLogStore.record("claude-network-error", details: [
                "attempt": attempt,
                "willRetry": attempt < Self.maxRetries,
                "error": error.localizedDescription,
            ])
            if attempt < Self.maxRetries {
                retry(request: request, attempt: attempt, onText: onText, completion: completion)
                return
            }
            completion(["ok": false, "errorKind": "network", "error": error.localizedDescription])
            return
        }

        let status = outcome.status
        let httpResponse = outcome.response
        DebugLogStore.record("claude-http", details: ["status": status, "attempt": attempt])

        if status == 200 {
            if let streamError = outcome.streamError {
                completion(["ok": false, "errorKind": "api-error", "error": streamError])
                return
            }
            if chatMode, outcome.stopReason == "max_tokens",
               !outcome.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                completion(["ok": true, "text": outcome.text])
                return
            }
            completion(Self.finalize(text: outcome.text, stopReason: outcome.stopReason))
            return
        }

        let bodyText = outcome.errorBody
        let message = Self.errorMessage(from: bodyText) ?? "HTTP \(status)"
        if status == 429 {
            // 上限到達（spend cap）の429にはretry-afterが無い。その場合は待機秒数を返さない。
            var resp: [String: Any] = [
                "ok": false, "errorKind": "rate-limit", "error": message, "httpStatus": status,
            ]
            if let retry = GeminiClient.retryAfterSeconds(from: httpResponse) { resp["retryAfter"] = retry }
            DebugLogStore.record("claude-rate-limit", details: ["retryAfter": resp["retryAfter"] ?? 0])
            completion(resp)
            return
        }

        // x-should-retry: false が付いた失敗は再試行しない（公式の再試行指針）。
        let shouldRetryHeader = httpResponse?.value(forHTTPHeaderField: "x-should-retry")?.lowercased()
        if status >= 500, shouldRetryHeader != "false", attempt < Self.maxRetries {
            retry(request: request, attempt: attempt, onText: onText, completion: completion)
            return
        }

        let kind = (status == 401 || status == 403) ? "authentication" : "api-error"
        let prefix = status == 529 ? "Claude APIが混雑しています: " : ""
        completion(["ok": false, "errorKind": kind, "error": prefix + message,
                    "httpStatus": status, "raw": String(bodyText.prefix(1200))])
    }

    private func retry(request: URLRequest, attempt: Int, onText: @escaping (String) -> Void,
                       completion: @escaping ([String: Any]) -> Void) {
        ProviderRequestGate.claude.enqueueRetry {
            self.send(request: request, attempt: attempt + 1, onText: onText, completion: completion)
        }
    }

    /// 停止理由を確かめ、途中で切れた・拒否された出力を成功として扱わない。
    static func finalize(text: String, stopReason: String) -> [String: Any] {
        if stopReason == "max_tokens" {
            return ["ok": false, "errorKind": "invalid-response",
                    "error": "出力が上限（max_tokens）で途切れました。圧縮率を上げて再試行してください"]
        }
        if stopReason == "refusal" {
            return ["ok": false, "errorKind": "api-error", "error": "Claudeが安全上の理由で応答を拒否しました"]
        }
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return ["ok": false, "errorKind": "invalid-response",
                    "error": "Claude response did not contain output text (stop=\(stopReason))"]
        }
        return ["ok": true, "text": text]
    }

    /// {"type":"error","error":{"type":"...","message":"..."}} から説明文を取り出す。
    static func errorMessage(from body: String) -> String? {
        guard let data = body.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let error = root["error"] as? [String: Any] else {
            return body.isEmpty ? nil : String(body.prefix(1200))
        }
        return (error["message"] as? String) ?? (error["type"] as? String)
    }
}

/// Messages APIのSSEを受け取り、本文の増分（text_delta）を積み上げる。
/// 思考（thinking_delta）は表示しないため捨てる。HTTPエラー時は本文をそのまま溜める。
final class ClaudeStreamReceiver: NSObject, URLSessionDataDelegate {
    struct Outcome {
        var status = 0
        var response: HTTPURLResponse?
        var text = ""
        var stopReason = ""
        var streamError: String?
        var errorBody = ""
        var error: Error?
    }

    private var outcome = Outcome()
    private var pending = Data()
    private var errorData = Data()
    private let onText: (String) -> Void
    private let completion: (Outcome) -> Void

    init(onText: @escaping (String) -> Void, completion: @escaping (Outcome) -> Void) {
        self.onText = onText
        self.completion = completion
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        outcome.response = response as? HTTPURLResponse
        outcome.status = outcome.response?.statusCode ?? 0
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard outcome.status == 200 else {
            errorData.append(data)
            return
        }
        pending.append(data)
        while let newline = pending.firstIndex(of: 0x0A) {
            let line = Data(pending[pending.startIndex..<newline])
            pending = Data(pending[pending.index(after: newline)...])
            handle(line: String(decoding: line, as: UTF8.self))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if !pending.isEmpty {
            handle(line: String(decoding: pending, as: UTF8.self))
            pending = Data()
        }
        outcome.error = error
        outcome.errorBody = String(decoding: errorData, as: UTF8.self)
        session.finishTasksAndInvalidate()
        completion(outcome)
    }

    private func handle(line rawLine: String) {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        guard line.hasPrefix("data:") else { return }
        let payload = line.dropFirst("data:".count).trimmingCharacters(in: .whitespaces)
        guard let data = payload.data(using: .utf8),
              let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        switch event["type"] as? String {
        case "content_block_delta":
            if let delta = event["delta"] as? [String: Any], (delta["type"] as? String) == "text_delta",
               let text = delta["text"] as? String {
                outcome.text += text
                onText(outcome.text)
            }
        case "message_delta":
            if let delta = event["delta"] as? [String: Any], let reason = delta["stop_reason"] as? String {
                outcome.stopReason = reason
            }
        case "error":
            // 200を返した後の失敗（過負荷など）はSSEのerrorイベントで届く。
            let error = event["error"] as? [String: Any]
            let message = error?["message"] as? String ?? "stream error"
            outcome.streamError = (error?["type"] as? String) == "overloaded_error"
                ? "Claude APIが混雑しています: \(message)" : message
        default:
            break
        }
    }
}

// MARK: - 要約の途中経過（Safari）

/// Safariのネイティブ処理は1回の要求に1回しか返せない。生成途中の本文をここに溜め、
/// background.jsが`summaryProgress`で取りに来る。拡張のプロセスが終了すると失われる。
enum SummaryStreamStore {
    private struct Entry {
        var text: String
        var result: [String: Any]?
        var updatedAt: Date
    }

    private static var entries: [String: Entry] = [:]
    private static let lock = NSLock()
    private static let retention: TimeInterval = 15 * 60

    static func isValidId(_ id: String) -> Bool {
        id.count <= 100 && id.range(of: "^[A-Za-z0-9._-]+$", options: .regularExpression) != nil
    }

    static func start(_ id: String) {
        lock.lock()
        defer { lock.unlock() }
        let now = Date()
        entries = entries.filter { now.timeIntervalSince($0.value.updatedAt) < retention }
        entries[id] = Entry(text: "", result: nil, updatedAt: now)
    }

    static func update(_ id: String, text: String) {
        lock.lock()
        defer { lock.unlock() }
        entries[id]?.text = text
        entries[id]?.updatedAt = Date()
    }

    static func finish(_ id: String, result: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        entries[id]?.result = result
        entries[id]?.updatedAt = Date()
    }

    /// 完了していれば最終結果を返して消す。途中なら本文を返す。見つからなければnil。
    static func take(_ id: String) -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = entries[id] else { return nil }
        if let result = entry.result {
            entries.removeValue(forKey: id)
            return result
        }
        return ["ok": false, "errorKind": "pending", "streamId": id, "text": entry.text]
    }
}

// MARK: - デバッグログ

enum DebugLogStore {
    private static var currentGeneration = 0
    private static let maxBytes = 5 * 1024 * 1024
    private static let keepBytes = 3 * 1024 * 1024

    private static let timestampFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS OOOO"
        return formatter
    }()

    /// native 側のイベントを source:"native" として記録する。API キーは含めない。
    @discardableResult
    static func record(_ event: String, details: [String: Any] = [:]) -> [String: Any] {
        var entry: [String: Any] = [
            "ts": timestampFormatter.string(from: Date()),
            "source": "native",
            "build": nativeBuild,
            "event": event,
        ]
        if !details.isEmpty { entry["details"] = details }
        return append(entry)
    }

    static var logURL: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("YouYakuTube", isDirectory: true)
            .appendingPathComponent("youyakutube-debug.jsonl")
    }

    static func append(_ entry: [String: Any], generation: Int? = nil) -> [String: Any] {
        appendMany([entry], generation: generation)
    }

    static func appendMany(_ entries: [[String: Any]], generation: Int? = nil) -> [String: Any] {
        if let generation, generation < currentGeneration {
            return ["ok": true, "count": 0, "stale": true, "logPath": logURL.path]
        }
        do {
            var data = Data()
            for entry in entries {
                guard JSONSerialization.isValidJSONObject(entry) else {
                    return ["ok": false, "errorKind": "log", "error": "invalid log object", "logPath": logURL.path]
                }
                let line = try JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys])
                data.append(line)
                data.append(0x0A)
            }

            try FileManager.default.createDirectory(
                at: logURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            if !FileManager.default.fileExists(atPath: logURL.path) {
                let created = FileManager.default.createFile(atPath: logURL.path, contents: nil)
                if !created {
                    return ["ok": false, "errorKind": "log", "error": "create log file failed", "logPath": logURL.path]
                }
            }

            let handle = try FileHandle(forWritingTo: logURL)
            handle.seekToEndOfFile()
            handle.write(data)
            handle.closeFile()
        } catch {
            return ["ok": false, "errorKind": "log", "error": error.localizedDescription, "logPath": logURL.path]
        }
        rotateIfNeeded()
        return ["ok": true, "count": entries.count, "logPath": logURL.path]
    }

    /// ログが maxBytes を超えたら末尾 keepBytes 相当だけ残して切り詰める（行頭境界を維持）。
    private static func rotateIfNeeded() {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: logURL.path),
              let size = (attrs[.size] as? NSNumber)?.intValue, size > maxBytes,
              let data = try? Data(contentsOf: logURL) else { return }
        let startIndex = max(0, data.count - keepBytes)
        var slice = data.subdata(in: startIndex..<data.count)
        if let newline = slice.firstIndex(of: 0x0A), newline + 1 < slice.count {
            slice = slice.subdata(in: (newline + 1)..<slice.count)
        }
        try? slice.write(to: logURL, options: .atomic)
    }

    static func clear(generation: Int? = nil) -> [String: Any] {
        if let generation {
            currentGeneration = max(currentGeneration, generation)
        } else {
            currentGeneration += 1
        }
        do {
            try FileManager.default.createDirectory(
                at: logURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try Data().write(to: logURL, options: .atomic)
            return ["ok": true, "logPath": logURL.path]
        } catch {
            return ["ok": false, "errorKind": "log", "error": error.localizedDescription, "logPath": logURL.path]
        }
    }
}

// MARK: - インストール済みフォント

/// 設定画面の「文字の表示」で選べるよう、OSのフォントファミリー名を返す。
/// Safariのページは利用者がインストールしたフォント（/System 以外）を使えないため、
/// その区別を `userInstalled` で返す。フォントのファイル名や場所は返さない。
enum InstalledFonts {
    static func list() -> [[String: Any]] {
        #if os(macOS)
        let families = NSFontManager.shared.availableFontFamilies
        return families.sorted { $0.localizedStandardCompare($1) == .orderedAscending }.map { family in
            let postScript = (NSFontManager.shared.availableMembers(ofFontFamily: family)?.first?.first as? String) ?? family
            let descriptor = CTFontDescriptorCreateWithNameAndSize(postScript as CFString, 12)
            let url = CTFontDescriptorCopyAttribute(descriptor, kCTFontURLAttribute) as? URL
            return ["family": family, "userInstalled": !(url?.path.hasPrefix("/System/") ?? true)]
        }
        #else
        return UIFont.familyNames.sorted().map { ["family": $0, "userInstalled": false] }
        #endif
    }
}

// MARK: - 拡張ハンドラ

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        let item = context.inputItems.first as? NSExtensionItem
        let rawMessage: Any?
        if #available(iOS 15.0, macOS 11.0, *) {
            rawMessage = item?.userInfo?[SFExtensionMessageKey]
        } else {
            rawMessage = item?.userInfo?["message"]
        }

        guard let message = rawMessage as? [String: Any],
              let type = message["type"] as? String else {
            respond(context, with: ["ok": false, "errorKind": "unknown", "error": "invalid message"])
            return
        }

        switch type {
        case "listProviders":
            respond(context, with: [
                "ok": true,
                "protocolVersion": 2,
                "providers": providerDescriptors,
            ])

        case "listModels":
            let provider = requestedProvider(message)
            guard isSupportedProvider(provider) else {
                respond(context, with: unsupportedProviderResponse())
                return
            }
            guard let key = KeychainStore.loadApiKey(provider: provider) else {
                respond(context, with: ["ok": false, "errorKind": "no-api-key", "error": "APIキーを保存するとモデル一覧を取得できます"])
                return
            }
            let done: ([String: Any]) -> Void = { [weak self] result in
                self?.respond(context, with: result)
            }
            if provider == claudeProvider {
                ClaudeModelCatalog.list(apiKey: key, completion: done)
            } else {
                GeminiModelCatalog.list(apiKey: key, completion: done)
            }

        case "setApiKey", "setCredential":
            let provider = requestedProvider(message)
            guard isSupportedProvider(provider) else {
                respond(context, with: unsupportedProviderResponse())
                return
            }
            let key = (message["apiKey"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if key.isEmpty {
                respond(context, with: ["ok": false, "error": "empty key"])
            } else {
                let status = KeychainStore.saveApiKey(key, provider: provider)
                let ok = status == errSecSuccess
                let error = ok ? "" : (SecCopyErrorMessageString(status, nil) as String? ?? "Keychain error \(status)")
                DebugLogStore.record("set-api-key", details: [
                    "provider": provider,
                    "ok": ok,
                    "keychainStatus": Int(status),
                ])
                respond(context, with: [
                    "ok": ok,
                    "provider": provider,
                    "errorKind": ok ? "" : "keychain",
                    "error": error,
                    "keychainStatus": Int(status),
                ])
            }

        case "deleteApiKey", "deleteCredential":
            let provider = requestedProvider(message)
            guard isSupportedProvider(provider) else {
                respond(context, with: unsupportedProviderResponse())
                return
            }
            let status = KeychainStore.deleteApiKey(provider: provider)
            let deleted = status == errSecSuccess || status == errSecItemNotFound
            DebugLogStore.record("delete-api-key", details: [
                "provider": provider,
                "ok": deleted,
                "keychainStatus": Int(status),
            ])
            respond(context, with: [
                "ok": deleted,
                "provider": provider,
                "errorKind": deleted ? "" : "keychain",
                "keychainStatus": Int(status),
            ])

        case "getStatus":
            let provider = requestedProvider(message)
            guard isSupportedProvider(provider) else {
                respond(context, with: unsupportedProviderResponse())
                return
            }
            let keyResult = KeychainStore.loadApiKeyWithStatus(provider: provider)
            let keychainOk = keyResult.status == errSecSuccess || keyResult.status == errSecItemNotFound
            respond(context, with: [
                "ok": true,
                "provider": provider,
                "hasCredential": keyResult.key != nil,
                "hasApiKey": keyResult.key != nil,
                "keychainOk": keychainOk,
                "keychainStatus": Int(keyResult.status),
                "logPath": DebugLogStore.logURL.path,
                "logFileExists": FileManager.default.fileExists(atPath: DebugLogStore.logURL.path)
            ])

        case "appendLog":
            let entry = message["entry"] as? [String: Any] ?? [:]
            let generation = message["generation"] as? Int
            respond(context, with: DebugLogStore.append(entry, generation: generation))

        case "appendLogs":
            let entries = message["entries"] as? [[String: Any]] ?? []
            let generation = message["generation"] as? Int
            respond(context, with: DebugLogStore.appendMany(entries, generation: generation))

        case "clearLogFile":
            let generation = message["generation"] as? Int
            respond(context, with: DebugLogStore.clear(generation: generation))

        case "summarize":
            handleSummarize(message, context: context)

        case "chat":
            handleChat(message, context: context)

        case "listFonts":
            respond(context, with: ["ok": true, "fonts": InstalledFonts.list()])

        case "summaryProgress":
            let streamId = message["streamId"] as? String ?? ""
            if SummaryStreamStore.isValidId(streamId), let progress = SummaryStreamStore.take(streamId) {
                respond(context, with: progress)
            } else {
                respond(context, with: [
                    "ok": false,
                    "errorKind": "stream-lost",
                    "error": "要約の途中経過が見つかりません。拡張機能の処理が再起動した可能性があります。「再生成」で再試行してください。",
                ])
            }

        default:
            respond(context, with: ["ok": false, "errorKind": "unknown", "error": "unknown type"])
        }
    }

    private func unsupportedProviderResponse() -> [String: Any] {
        ["ok": false, "errorKind": "unsupported-provider", "error": "未対応のAIプロバイダーです"]
    }

    private func handleSummarize(_ message: [String: Any], context: NSExtensionContext) {
        let provider = requestedProvider(message)
        guard isSupportedProvider(provider) else {
            respond(context, with: unsupportedProviderResponse())
            return
        }
        guard let apiKey = KeychainStore.loadApiKey(provider: provider) else {
            respond(context, with: ["ok": false, "errorKind": "no-api-key", "provider": provider])
            return
        }
        guard let model = message["model"] as? String,
              let prompt = message["prompt"] as? String,
              let transcript = message["transcript"] as? String else {
            respond(context, with: ["ok": false, "errorKind": "unknown", "error": "missing params"])
            return
        }

        let transcriptLength = transcript.trimmingCharacters(in: .whitespacesAndNewlines).count
        let requestedStreamId = (message["stream"] as? Bool) == true ? message["streamId"] as? String : nil
        let streamId = provider == claudeProvider ? requestedStreamId.flatMap {
            SummaryStreamStore.isValidId($0) ? $0 : nil
        } : nil
        DebugLogStore.record("summarize-native-start", details: [
            "provider": provider,
            "model": model,
            "transcriptLength": transcriptLength,
            "stream": streamId != nil,
        ])
        let finalize: ([String: Any]) -> [String: Any] = { result in
            var result = result
            result["provider"] = provider
            result["model"] = result["model"] ?? model
            DebugLogStore.record("summarize-native-done", details: [
                "provider": provider,
                "ok": result["ok"] ?? false,
                "errorKind": result["errorKind"] ?? "",
                "httpStatus": result["httpStatus"] ?? "",
                "apiDurationMs": result["apiDurationMs"] ?? "",
                "firstTextMs": result["firstTextMs"] ?? "",
                "queueWaitMs": result["queueWaitMs"] ?? "",
                "retryAfter": result["retryAfter"] ?? "",
                "quotaDiagnostics": result["quotaDiagnostics"] ?? [],
            ])
            return result
        }
        if provider == claudeProvider {
            let thinkingOff = (message["thinking"] as? String) == "off"
            let effort = message["effort"] as? String
            let client = ClaudeClient(apiKey: apiKey)
            if let streamId {
                // 途中経過は SummaryStreamStore に溜め、この要求にはすぐ「処理中」を返す。
                SummaryStreamStore.start(streamId)
                client.summarize(model: model, prompt: prompt, transcript: transcript, thinkingOff: thinkingOff,
                                 effort: effort, onText: { SummaryStreamStore.update(streamId, text: $0) }) { result in
                    SummaryStreamStore.finish(streamId, result: finalize(result))
                }
                respond(context, with: ["ok": false, "errorKind": "pending", "streamId": streamId,
                                        "provider": provider])
                return
            }
            client.summarize(model: model, prompt: prompt, transcript: transcript, thinkingOff: thinkingOff,
                             effort: effort) {
                [weak self] result in
                self?.respond(context, with: finalize(result))
            }
        } else {
            GeminiClient(apiKey: apiKey).summarize(model: model, prompt: prompt, transcript: transcript,
                                                   effort: message["effort"] as? String) {
                [weak self] result in
                self?.respond(context, with: finalize(result))
            }
        }
    }

    /// 要約後の質問。要約と同じ経路（Claudeは途中経過をSummaryStreamStoreへ溜める）。
    /// ログには字幕・質問の本文を入れず、長さと時間だけを残す。
    private func handleChat(_ message: [String: Any], context: NSExtensionContext) {
        let provider = requestedProvider(message)
        guard isSupportedProvider(provider) else {
            respond(context, with: unsupportedProviderResponse())
            return
        }
        guard let apiKey = KeychainStore.loadApiKey(provider: provider) else {
            respond(context, with: ["ok": false, "errorKind": "no-api-key", "provider": provider])
            return
        }
        guard let model = message["model"] as? String,
              let system = message["system"] as? String,
              let transcript = message["transcript"] as? String else {
            respond(context, with: ["ok": false, "errorKind": "unknown", "error": "missing params"])
            return
        }
        let messages = sanitizedChatMessages(message["messages"])
        let requestedStreamId = (message["stream"] as? Bool) == true ? message["streamId"] as? String : nil
        let streamId = provider == claudeProvider ? requestedStreamId.flatMap {
            SummaryStreamStore.isValidId($0) ? $0 : nil
        } : nil
        DebugLogStore.record("chat-native-start", details: [
            "provider": provider,
            "model": model,
            "messageCount": messages.count,
            "questionLength": messages.last?.content.count ?? 0,
            "transcriptLength": transcript.count,
            "stream": streamId != nil,
        ])
        let finalize: ([String: Any]) -> [String: Any] = { result in
            var result = result
            result["provider"] = provider
            result["model"] = result["model"] ?? model
            DebugLogStore.record("chat-native-done", details: [
                "provider": provider,
                "ok": result["ok"] ?? false,
                "errorKind": result["errorKind"] ?? "",
                "httpStatus": result["httpStatus"] ?? "",
                "apiDurationMs": result["apiDurationMs"] ?? "",
                "firstTextMs": result["firstTextMs"] ?? "",
                "queueWaitMs": result["queueWaitMs"] ?? "",
                "answerLength": (result["text"] as? String)?.count ?? 0,
            ])
            return result
        }
        let effort = message["effort"] as? String
        if provider == claudeProvider {
            let thinkingOff = (message["thinking"] as? String) == "off"
            let client = ClaudeClient(apiKey: apiKey)
            if let streamId {
                SummaryStreamStore.start(streamId)
                client.chat(model: model, system: system, transcript: transcript, messages: messages,
                            thinkingOff: thinkingOff, effort: effort,
                            onText: { SummaryStreamStore.update(streamId, text: $0) }) { result in
                    SummaryStreamStore.finish(streamId, result: finalize(result))
                }
                respond(context, with: ["ok": false, "errorKind": "pending", "streamId": streamId,
                                        "provider": provider])
                return
            }
            client.chat(model: model, system: system, transcript: transcript, messages: messages,
                        thinkingOff: thinkingOff, effort: effort) { [weak self] result in
                self?.respond(context, with: finalize(result))
            }
        } else {
            GeminiClient(apiKey: apiKey).chat(model: model, system: system, transcript: transcript,
                                              messages: messages, effort: effort) { [weak self] result in
                self?.respond(context, with: finalize(result))
            }
        }
    }

    private func respond(_ context: NSExtensionContext, with payload: [String: Any]) {
        var payload = payload
        payload["nativeBuild"] = nativeBuild

        let response = NSExtensionItem()
        if #available(iOS 15.0, macOS 11.0, *) {
            response.userInfo = [SFExtensionMessageKey: payload]
        } else {
            response.userInfo = ["message": payload]
        }
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }
}
