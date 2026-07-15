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

private let nativeBuild = "native-20260715-2225"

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

// MARK: - Gemini クライアント

struct GeminiClient {
    let apiKey: String

    private static let interactionsEndpoint = URL(string: "https://generativelanguage.googleapis.com/v1beta/interactions")!
    private static let maxRetries = 2
    private static let requestTimeout: TimeInterval = 180

    /// 字幕テキストだけを Gemini に渡す。YouTube URL 動画入力は遅いため現在は使わない。
    func summarize(url: String, model: String, prompt: String, transcript: String?,
                   completion: @escaping ([String: Any]) -> Void) {
        let trimmedTranscript = transcript?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmedTranscript.isEmpty else {
            completion(["ok": false, "errorKind": "caption-unavailable", "error": "caption transcript is required"])
            return
        }
        let input: [[String: String]] = [[
            "type": "text",
            "text": "\(prompt)\n\n字幕テキスト:\n\(trimmedTranscript)"
        ]]

        let body: [String: Any] = [
            "model": model,
            "input": input,
        ]

        guard let httpBody = try? JSONSerialization.data(withJSONObject: body) else {
            completion(["ok": false, "errorKind": "unknown", "error": "encode failed"])
            return
        }

        var request = URLRequest(url: Self.interactionsEndpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("2026-05-20", forHTTPHeaderField: "Api-Revision")
        request.setValue(apiKey, forHTTPHeaderField: "x-goog-api-key")
        request.httpBody = httpBody

        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = Self.requestTimeout
        config.timeoutIntervalForResource = Self.requestTimeout
        let session = URLSession(configuration: config)

        send(session: session, request: request, attempt: 0, completion: completion)
    }

    private func send(session: URLSession, request: URLRequest, attempt: Int,
                      completion: @escaping ([String: Any]) -> Void) {
        let task = session.dataTask(with: request) { data, response, error in
            if let error = error {
                if attempt < Self.maxRetries {
                    Self.retry(session: session, request: request, attempt: attempt,
                               completion: completion, client: self)
                    return
                }
                completion(["ok": false, "errorKind": "network", "error": error.localizedDescription])
                return
            }

            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let bodyText = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""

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
                var resp: [String: Any] = ["ok": false, "errorKind": "rate-limit",
                                           "error": Self.errorMessage(from: bodyText) ?? "Gemini rate limit"]
                if let retry = Self.retryDelaySeconds(from: bodyText) { resp["retryAfter"] = retry }
                completion(resp)
                return
            }

            if (500...599).contains(status), attempt < Self.maxRetries {
                Self.retry(session: session, request: request, attempt: attempt,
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

    private static func retry(session: URLSession, request: URLRequest, attempt: Int,
                              completion: @escaping ([String: Any]) -> Void, client: GeminiClient) {
        let delay = pow(2.0, Double(attempt))
        DispatchQueue.global().asyncAfter(deadline: .now() + delay) {
            client.send(session: session, request: request, attempt: attempt + 1, completion: completion)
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
        guard let range = body.range(of: "\"retryDelay\"") else { return nil }
        let tail = body[range.upperBound...]
        let digits = tail.drop { !$0.isNumber }.prefix { $0.isNumber }
        return Int(digits)
    }
}

// MARK: - デバッグログ

enum DebugLogStore {
    private static var currentGeneration = 0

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
            defer {
                handle.closeFile()
            }
            handle.seekToEndOfFile()
            handle.write(data)
            return ["ok": true, "count": entries.count, "logPath": logURL.path]
        } catch {
            return ["ok": false, "errorKind": "log", "error": error.localizedDescription, "logPath": logURL.path]
        }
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
                respond(context, with: ["ok": ok])
            }

        case "deleteApiKey":
            respond(context, with: ["ok": KeychainStore.deleteApiKey()])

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
        client.summarize(url: url, model: model, prompt: prompt, transcript: transcript) { [weak self] result in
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
