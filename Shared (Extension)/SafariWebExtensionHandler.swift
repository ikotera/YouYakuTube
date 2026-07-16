//
//  SafariWebExtensionHandler.swift
//  Shared (Extension)
//
//  拡張のネイティブ側。API キーを Keychain に保管し、Gemini への要約リクエストを
//  ネイティブから実行する。API キーは JS 側へ返さない。
//

import Foundation
import SafariServices
import Security
import os.log

private let nativeBuild = "native-20260716-gemini-31-lite-v2"

// MARK: - Keychain（拡張自身のデフォルトアクセスグループを使用。App Group 不要）

enum KeychainStore {
    private static let service = "com.youyakutube.gemini"
    private static let account = "apiKey"

    static func saveApiKey(_ key: String) -> Bool {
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
        let status = SecItemAdd(attributes as CFDictionary, nil)
        return status == errSecSuccess
    }

    static func loadApiKey() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    static func deleteApiKey() -> Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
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

// MARK: - Gemini リクエストゲート

/// 拡張プロセス全体で Gemini への HTTP 呼び出しを直列化する。
/// Gemini 3.1 Flash Lite 無料枠（15 RPM）に20%の余裕を持たせ、
/// 初回送信と再試行のすべてを最大12 RPMに抑える。
final class GeminiRequestGate {
    static let shared = GeminiRequestGate()
    static let minimumIntervalSeconds: TimeInterval = 5

    private struct PendingRequest {
        let queuedAt: Date
        let model: String
        let operation: (Int) -> Void
        let reject: (Int, [String: Any]) -> Void
    }

    private let queue = DispatchQueue(label: "com.youyakutube.gemini-request-gate")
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
            DebugLogStore.record("gemini-request-enqueued", details: [
                "queueDepth": self.pending.count,
                "minimumIntervalSeconds": Int(Self.minimumIntervalSeconds),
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
                let cooldown = max(retryAfter, Self.minimumIntervalSeconds)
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
            DebugLogStore.record("gemini-request-finished", details: [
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
            let intervalBoundary = lastHTTPStartedAt.addingTimeInterval(Self.minimumIntervalSeconds)
            if intervalBoundary > earliest { earliest = intervalBoundary }
        }
        let delay = max(0, earliest.timeIntervalSince(now))
        DebugLogStore.record("gemini-http-scheduled", details: [
            "kind": kind,
            "delayMs": Int(delay * 1000),
            "minimumIntervalSeconds": Int(Self.minimumIntervalSeconds),
        ])
        queue.asyncAfter(deadline: .now() + delay) {
            self.lastHTTPStartedAt = Date()
            DebugLogStore.record("gemini-http-dispatched", details: ["kind": kind])
            operation()
        }
    }
}

// MARK: - Gemini クライアント

struct GeminiClient {
    let apiKey: String

    private static let interactionsEndpoint = URL(string: "https://generativelanguage.googleapis.com/v1beta/interactions")!
    private static let maxRetries = 2
    private static let requestTimeout: TimeInterval = 180

    /// 通常要約と診断計測の両方から使う。sourceMode と apiMode で入力形式を切り替える。
    func summarize(url: String, model: String, prompt: String, transcript: String?,
                   apiMode: String = "interactions", sourceMode: String = "youtube-caption",
                   completion: @escaping ([String: Any]) -> Void) {
        let trimmedTranscript = transcript?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if sourceMode == "youtube-caption" && trimmedTranscript.isEmpty {
            completion(["ok": false, "errorKind": "caption-unavailable", "error": "caption transcript is required"])
            return
        }

        if let resetAt = GeminiDailyQuotaStore.blockedUntil(for: model) {
            var response = GeminiDailyQuotaStore.response(model: model, resetAt: resetAt)
            response["apiMode"] = apiMode
            response["sourceMode"] = sourceMode
            DebugLogStore.record("gemini-daily-quota-blocked", details: [
                "model": model,
                "retryAfter": response["retryAfter"] ?? 0,
                "quotaResetAt": response["quotaResetAt"] ?? "",
            ])
            completion(response)
            return
        }

        let requestInfo: (url: URL, body: [String: Any], usesInteractions: Bool)
        if apiMode == "generateContent" {
            requestInfo = (
                Self.generateContentEndpoint(model: model),
                Self.generateContentBody(prompt: prompt, transcript: trimmedTranscript),
                false
            )
        } else {
            requestInfo = (
                Self.interactionsEndpoint,
                Self.interactionsBody(url: url, model: model, prompt: prompt, transcript: trimmedTranscript, sourceMode: sourceMode),
                true
            )
        }

        guard let httpBody = try? JSONSerialization.data(withJSONObject: requestInfo.body) else {
            completion(["ok": false, "errorKind": "unknown", "error": "encode failed"])
            return
        }

        var request = URLRequest(url: requestInfo.url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if requestInfo.usesInteractions {
            request.setValue("2026-05-20", forHTTPHeaderField: "Api-Revision")
        }
        request.setValue(apiKey, forHTTPHeaderField: "x-goog-api-key")
        request.httpBody = httpBody

        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = Self.requestTimeout
        config.timeoutIntervalForResource = Self.requestTimeout
        let session = URLSession(configuration: config)
        GeminiRequestGate.shared.enqueue(model: model, reject: { queueWaitMs, blockedResponse in
            var result = blockedResponse
            result["apiMode"] = apiMode
            result["sourceMode"] = sourceMode
            result["queueWaitMs"] = queueWaitMs
            completion(result)
        }) { queueWaitMs in
            let startedAt = Date()
            self.send(session: session, request: request, model: model, attempt: 0) { result in
                var result = result
                result["apiMode"] = apiMode
                result["sourceMode"] = sourceMode
                result["apiDurationMs"] = Int(Date().timeIntervalSince(startedAt) * 1000)
                result["queueWaitMs"] = queueWaitMs
                let errorKind = result["errorKind"] as? String ?? ""
                let retryAfter = errorKind == "rate-limit"
                    ? TimeInterval(result["retryAfter"] as? Int ?? Int(GeminiRequestGate.minimumIntervalSeconds))
                    : nil
                if errorKind == "daily-quota" {
                    GeminiRequestGate.shared.finish(blockedModel: model, blockedResponse: result)
                } else {
                    GeminiRequestGate.shared.finish(retryAfter: retryAfter)
                }
                completion(result)
            }
        }
    }

    private static func interactionsBody(url: String, model: String, prompt: String,
                                         transcript: String, sourceMode: String) -> [String: Any] {
        let input: [[String: String]]
        if sourceMode == "youtube-url" {
            input = [
                ["type": "video", "uri": url],
                ["type": "text", "text": prompt],
            ]
        } else {
            input = [[
                "type": "text",
                "text": "\(prompt)\n\n字幕テキスト:\n\(transcript)"
            ]]
        }
        return [
            "model": model,
            "input": input,
        ]
    }

    private static func generateContentEndpoint(model: String) -> URL {
        let normalized = model.hasPrefix("models/") ? String(model.dropFirst("models/".count)) : model
        let escapedModel = normalized.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? normalized
        return URL(string: "https://generativelanguage.googleapis.com/v1beta/models/\(escapedModel):generateContent")!
    }

    private static func generateContentBody(prompt: String, transcript: String) -> [String: Any] {
        [
            "contents": [[
                "role": "user",
                "parts": [[
                    "text": "\(prompt)\n\n字幕テキスト:\n\(transcript)"
                ]]
            ]]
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
                        ?? Int(GeminiRequestGate.minimumIntervalSeconds)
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
            if status == 400 || status == 403 {
                let lowered = bodyText.lowercased()
                if lowered.contains("private") || lowered.contains("not accessible")
                    || lowered.contains("unsupported") || lowered.contains("permission")
                    || lowered.contains("unlisted") {
                    completion(["ok": false, "errorKind": "unavailable-video",
                                "error": message, "httpStatus": status, "raw": Self.redacted(bodyText)])
                    return
                }
            }

            completion(["ok": false, "errorKind": "unknown", "error": message,
                        "httpStatus": status, "raw": Self.redacted(bodyText)])
        }
        task.resume()
    }

    private static func retry(session: URLSession, request: URLRequest, model: String, attempt: Int,
                              completion: @escaping ([String: Any]) -> Void, client: GeminiClient) {
        GeminiRequestGate.shared.enqueueRetry {
            client.send(session: session, request: request, model: model, attempt: attempt + 1, completion: completion)
        }
    }

    /// Interactions API の output_text と、旧 generateContent 形式の text の両方を読めるようにする。
    private static func extractText(from data: Data) -> String? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }

        if let outputText = root["output_text"] as? String, !outputText.isEmpty {
            return outputText
        }

        if let steps = root["steps"] as? [[String: Any]] {
            let text = steps.compactMap { step -> String? in
                guard step["type"] as? String == "model_output" else { return nil }
                return collectText(in: step["content"] ?? step)
            }.joined()
            if !text.isEmpty { return text }
        }

        if let outputs = root["outputs"] {
            let text = collectText(in: outputs)
            if !text.isEmpty { return text }
        }

        if let output = root["output"] {
            let text = collectText(in: output)
            if !text.isEmpty { return text }
        }

        guard let candidates = root["candidates"] as? [[String: Any]],
              let first = candidates.first,
              let content = first["content"] as? [String: Any],
              let parts = content["parts"] as? [[String: Any]] else {
            return nil
        }
        let text = parts.compactMap { $0["text"] as? String }.joined()
        return text.isEmpty ? nil : text
    }

    private static func collectText(in value: Any?) -> String {
        guard let value else { return "" }
        if let text = value as? String { return text }
        if let array = value as? [Any] {
            return array.map { collectText(in: $0) }.joined()
        }
        if let dict = value as? [String: Any] {
            if let type = dict["type"] as? String,
               type != "text" && dict["text"] != nil {
                return ""
            }
            if let text = dict["text"] as? String { return text }
            return dict.values.map { collectText(in: $0) }.joined()
        }
        return ""
    }

    private static func diagnosticMessage(from data: Data) -> String {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return "Gemini response did not contain output text"
        }

        var parts: [String] = []
        if let status = root["status"] as? String { parts.append("status=\(status)") }
        if let finishReason = root["finishReason"] as? String { parts.append("finish=\(finishReason)") }
        if let steps = root["steps"] as? [[String: Any]] {
            let stepTypes = steps.compactMap { $0["type"] as? String }
            if !stepTypes.isEmpty { parts.append("steps=\(stepTypes.joined(separator: ","))") }
            let stopReasons = steps.compactMap { $0["finish_reason"] as? String }
            if !stopReasons.isEmpty { parts.append("step_finish=\(stopReasons.joined(separator: ","))") }
        }
        if let outputs = root["outputs"] as? [[String: Any]] {
            let outputTypes = outputs.compactMap { $0["type"] as? String }
            if !outputTypes.isEmpty { parts.append("outputs=\(outputTypes.joined(separator: ","))") }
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

    private static func retryAfterSeconds(from response: HTTPURLResponse?) -> Int? {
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
        case "setApiKey":
            let key = (message["apiKey"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if key.isEmpty {
                respond(context, with: ["ok": false, "error": "empty key"])
            } else {
                let ok = KeychainStore.saveApiKey(key)
                DebugLogStore.record("set-api-key", details: ["ok": ok])
                respond(context, with: ["ok": ok])
            }

        case "deleteApiKey":
            let deleted = KeychainStore.deleteApiKey()
            DebugLogStore.record("delete-api-key", details: ["ok": deleted])
            respond(context, with: ["ok": deleted])

        case "getStatus":
            respond(context, with: [
                "ok": true,
                "hasApiKey": KeychainStore.loadApiKey() != nil,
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

        default:
            respond(context, with: ["ok": false, "errorKind": "unknown", "error": "unknown type"])
        }
    }

    private func handleSummarize(_ message: [String: Any], context: NSExtensionContext) {
        guard let apiKey = KeychainStore.loadApiKey() else {
            respond(context, with: ["ok": false, "errorKind": "no-api-key"])
            return
        }
        guard let url = message["url"] as? String,
              let model = message["model"] as? String,
              let prompt = message["prompt"] as? String else {
            respond(context, with: ["ok": false, "errorKind": "unknown", "error": "missing params"])
            return
        }

        let client = GeminiClient(apiKey: apiKey)
        let transcript = message["transcript"] as? String
        let apiMode = message["apiMode"] as? String ?? "interactions"
        let sourceMode = message["sourceMode"] as? String ?? "youtube-caption"
        let hasTranscript = !(transcript?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        DebugLogStore.record("summarize-native-start", details: [
            "url": url,
            "model": model,
            "hasTranscript": hasTranscript,
            "apiMode": apiMode,
            "sourceMode": sourceMode,
        ])
        client.summarize(url: url, model: model, prompt: prompt, transcript: transcript,
                         apiMode: apiMode, sourceMode: sourceMode) { [weak self] result in
            DebugLogStore.record("summarize-native-done", details: [
                "ok": result["ok"] ?? false,
                "errorKind": result["errorKind"] ?? "",
                "httpStatus": result["httpStatus"] ?? "",
                "apiMode": result["apiMode"] ?? apiMode,
                "sourceMode": result["sourceMode"] ?? sourceMode,
                "apiDurationMs": result["apiDurationMs"] ?? "",
                "queueWaitMs": result["queueWaitMs"] ?? "",
                "retryAfter": result["retryAfter"] ?? "",
                "quotaDiagnostics": result["quotaDiagnostics"] ?? [],
            ])
            self?.respond(context, with: result)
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
