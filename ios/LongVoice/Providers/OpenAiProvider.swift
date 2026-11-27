import Foundation

private func isHttpUrl(_ url: String) -> Bool {
    let lower = url.lowercased()
    return lower.hasPrefix("http://") || lower.hasPrefix("https://")
}

/// Reasoning model via the OpenAI Responses API (streaming SSE).
/// Port of `server/providers/openai.ts`.
final class OpenAiLlm {
    let name = "openai"

    private let apiKey: String
    private let baseURL: String
    private let idleTimeoutMs: Int
    private let webSearchContextSize: String
    private let session: URLSession

    init(apiKey: String, baseURL: String, idleTimeoutMs: Int, webSearchContextSize: String = "medium") {
        self.apiKey = apiKey
        self.baseURL = baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.idleTimeoutMs = idleTimeoutMs
        self.webSearchContextSize = webSearchContextSize

        let cfg = URLSessionConfiguration.default
        cfg.waitsForConnectivity = true
        cfg.timeoutIntervalForRequest = idleTimeoutMs > 0 ? TimeInterval(idleTimeoutMs) / 1_000.0 : 600
        cfg.timeoutIntervalForResource = 24 * 60 * 60
        self.session = URLSession(configuration: cfg)
    }

    func stream(_ req: LlmRequest, onDelta: @MainActor @escaping (String) -> Void) async throws {
        guard !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ProviderError("OpenAI API key is missing.", provider: name)
        }
        guard let url = URL(string: "\(baseURL)/responses") else {
            throw ProviderError("Invalid OpenAI base URL.", provider: name)
        }

        var body: [String: Any] = [
            "model": req.model,
            "instructions": req.instructions,
            "input": req.input.map { ["role": $0.role, "content": $0.content] },
            "stream": true,
            "store": false,
            "max_output_tokens": req.maxOutputTokens,
        ]
        if req.reasoningEffort != "default" {
            body["reasoning"] = ["effort": req.reasoningEffort]
        }
        if req.webSearch {
            body["tools"] = [["type": "web_search", "search_context_size": webSearchContextSize]]
            body["include"] = ["web_search_call.action.sources"]
        }

        var urlReq = URLRequest(url: url)
        urlReq.httpMethod = "POST"
        urlReq.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        urlReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlReq.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        urlReq.httpBody = try JSONSerialization.data(withJSONObject: body)

        defer {
            Task { @MainActor in req.onActivity(nil) }
        }

        let (bytes, response) = try await session.bytes(for: urlReq)
        guard let http = response as? HTTPURLResponse else {
            throw ProviderError("Unexpected response from model provider.", provider: name)
        }

        if !(200...299).contains(http.statusCode) {
            var errData = Data()
            for try await b in bytes {
                errData.append(b)
                if errData.count > 8_192 { break }
            }
            let message = Self.parseApiError(errData) ?? "HTTP \(http.statusCode)"
            throw ProviderError(message, provider: name, status: http.statusCode)
        }

        var hasCitations = false
        var fallbackUrls: [String] = []
        var dataLines: [String] = []

        func processEvent() async throws -> Bool {
            guard !dataLines.isEmpty else { return false }
            let payload = dataLines.joined(separator: "\n")
            dataLines.removeAll(keepingCapacity: true)
            if payload == "[DONE]" { return true }
            guard let jsonData = payload.data(using: .utf8),
                  let event = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any],
                  let type = event["type"] as? String else { return false }

            switch type {
            case "response.web_search_call.in_progress", "response.web_search_call.searching":
                await req.onActivity(.searching)
            case "response.web_search_call.completed":
                await req.onActivity(nil)
            case "response.output_item.done":
                if let item = event["item"] as? [String: Any], (item["type"] as? String) == "web_search_call" {
                    await req.onActivity(nil)
                    if let action = item["action"] as? [String: Any], let actionType = action["type"] as? String {
                        if actionType == "search", let sources = action["sources"] as? [[String: Any]] {
                            for s in sources {
                                if let u = s["url"] as? String, isHttpUrl(u) { fallbackUrls.append(u) }
                            }
                        } else if actionType == "open_page", let u = action["url"] as? String, isHttpUrl(u) {
                            fallbackUrls.append(u)
                        }
                    }
                }
            case "response.output_text.annotation.added":
                if let annotation = event["annotation"] as? [String: Any],
                   (annotation["type"] as? String) == "url_citation",
                   let u = annotation["url"] as? String, isHttpUrl(u) {
                    hasCitations = true
                    let title = (annotation["title"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                    await req.onSource(SourceCitation(url: u, title: title))
                }
            case "response.output_text.delta":
                if let delta = event["delta"] as? String {
                    await req.onActivity(nil)
                    await onDelta(delta)
                }
            case "response.failed":
                let resp = event["response"] as? [String: Any]
                let err = resp?["error"] as? [String: Any]
                let msg = (err?["message"] as? String) ?? "Model response failed"
                throw ProviderError(msg, provider: name)
            case "response.incomplete":
                let resp = event["response"] as? [String: Any]
                let details = resp?["incomplete_details"] as? [String: Any]
                let reason = details?["reason"] as? String
                if reason != "max_output_tokens" {
                    throw ProviderError("Model response incomplete (\(reason ?? "unknown"))", provider: name)
                }
                return true
            case "error":
                let msg = (event["message"] as? String)
                    ?? ((event["error"] as? [String: Any])?["message"] as? String)
                    ?? "Model stream error"
                throw ProviderError(msg, provider: name)
            default:
                break
            }
            return false
        }

        // Read SSE line-by-line from raw bytes (preserving empty lines which delimit SSE events).
        var lineBuffer = Data()
        for try await byte in bytes {
            if Task.isCancelled { throw CancellationError() }
            if byte == 0x0A { // '\n'
                if lineBuffer.last == 0x0D { lineBuffer.removeLast() } // strip '\r'
                let line = String(data: lineBuffer, encoding: .utf8) ?? ""
                lineBuffer.removeAll(keepingCapacity: true)
                if line.isEmpty {
                    if try await processEvent() { break }
                } else if line.hasPrefix("data:") {
                    var value = String(line.dropFirst(5))
                    if value.hasPrefix(" ") { value.removeFirst() }
                    dataLines.append(value)
                }
            } else {
                lineBuffer.append(byte)
            }
        }
        if !lineBuffer.isEmpty, let line = String(data: lineBuffer, encoding: .utf8), line.hasPrefix("data:") {
            var value = String(line.dropFirst(5))
            if value.hasPrefix(" ") { value.removeFirst() }
            dataLines.append(value)
        }
        if !dataLines.isEmpty {
            _ = try await processEvent()
        }

        if !hasCitations && !fallbackUrls.isEmpty {
            var seen = Set<String>()
            for u in fallbackUrls where seen.insert(u).inserted {
                await req.onSource(SourceCitation(url: u, title: nil))
                if seen.count >= 5 { break }
            }
        }
    }

    private static func parseApiError(_ data: Data) -> String? {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        if let err = json["error"] as? [String: Any], let msg = err["message"] as? String { return msg }
        if let msg = json["message"] as? String { return msg }
        return nil
    }
}

/// Small, fast model that classifies interruptions.
/// Port of `OpenAiClassifier` in `server/providers/openai.ts`.
final class OpenAiClassifier {
    private let apiKey: String
    private let baseURL: String
    private let model: String
    private let session: URLSession

    init(apiKey: String, baseURL: String, model: String) {
        self.apiKey = apiKey
        self.baseURL = baseURL.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.model = model
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 6.0
        cfg.timeoutIntervalForResource = 6.0
        self.session = URLSession(configuration: cfg)
    }

    func classify(_ req: ClassifyRequest) async throws -> InterruptionIntent {
        guard let url = URL(string: "\(baseURL)/responses") else {
            throw ProviderError("Invalid OpenAI base URL.", provider: "openai")
        }
        let intents = InterruptionIntent.allCases.map(\.rawValue)
        let body: [String: Any] = [
            "model": model,
            "input": classifierPrompt(req),
            "store": false,
            "reasoning": ["effort": "none"],
            "max_output_tokens": 200,
            "text": [
                "format": [
                    "type": "json_schema",
                    "name": "interruption_intent",
                    "strict": true,
                    "schema": [
                        "type": "object",
                        "properties": ["intent": ["type": "string", "enum": intents]],
                        "required": ["intent"],
                        "additionalProperties": false,
                    ],
                ],
            ],
        ]

        var urlReq = URLRequest(url: url)
        urlReq.httpMethod = "POST"
        urlReq.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        urlReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlReq.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await session.data(for: urlReq)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            throw ProviderError("Classifier request failed", provider: "openai")
        }
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw ProviderError("Classifier returned invalid JSON", provider: "openai")
        }

        let outputText = extractOutputText(from: json)
        guard let textData = outputText.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: textData) as? [String: Any],
              let raw = parsed["intent"] as? String,
              let intent = InterruptionIntent(rawValue: raw) else {
            throw ProviderError("Classifier returned an unexpected intent", provider: "openai")
        }
        return intent
    }

    private func extractOutputText(from json: [String: Any]) -> String {
        if let direct = json["output_text"] as? String, !direct.isEmpty { return direct }
        guard let output = json["output"] as? [[String: Any]] else { return "" }
        var parts: [String] = []
        for item in output where (item["type"] as? String) == "message" {
            if let content = item["content"] as? [[String: Any]] {
                for block in content where (block["type"] as? String) == "output_text" {
                    if let t = block["text"] as? String { parts.append(t) }
                }
            }
        }
        return parts.joined()
    }
}
