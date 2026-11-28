import Foundation

/// ElevenLabs streaming TTS (`POST /v1/text-to-speech/{voice_id}/stream`).
/// Port of `server/providers/elevenlabs.ts`.
final class ElevenLabsTts {
    let name = "elevenlabs"

    private let apiKey: String
    private let outputFormat: String
    private let bitrateKbps: Double
    private let session: URLSession

    init(apiKey: String, outputFormat: String) {
        self.apiKey = apiKey
        self.outputFormat = outputFormat
        // Parse bitrate from formats like "mp3_44100_128".
        let parts = outputFormat.split(separator: "_")
        self.bitrateKbps = parts.last.flatMap { Double($0) } ?? 128.0
        let cfg = URLSessionConfiguration.default
        cfg.waitsForConnectivity = true
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 60
        self.session = URLSession(configuration: cfg)
    }

    func synthesize(_ req: TtsRequest) async throws -> TtsResult {
        guard !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ProviderError("ElevenLabs API key is missing.", provider: name)
        }
        var lastError: Error?
        for attempt in 0..<2 {
            do {
                return try await once(req)
            } catch {
                if isCancellationError(error) || Task.isCancelled { throw error }
                lastError = error
                if let pe = error as? ProviderError, let status = pe.status,
                   status >= 400 && status < 500 && status != 429 {
                    break
                }
                if attempt == 0 {
                    try await Task.sleep(for: .milliseconds(400))
                }
            }
        }
        throw lastError ?? ProviderError("Speech synthesis failed.", provider: name)
    }

    private func once(_ req: TtsRequest) async throws -> TtsResult {
        let encodedVoice = req.voiceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? req.voiceId
        guard let url = URL(string: "https://api.elevenlabs.io/v1/text-to-speech/\(encodedVoice)/stream?output_format=\(outputFormat)") else {
            throw ProviderError("Invalid voice ID.", provider: name)
        }

        var body: [String: Any] = [
            "text": req.text,
            "model_id": req.model.rawValue,
        ]
        if req.model.supportsStitching {
            if let prev = req.previousText, !prev.isEmpty {
                body["previous_text"] = String(prev.suffix(500))
            }
            if let next = req.nextText, !next.isEmpty {
                body["next_text"] = String(next.prefix(500))
            }
        }

        var urlReq = URLRequest(url: url)
        urlReq.httpMethod = "POST"
        urlReq.setValue(apiKey, forHTTPHeaderField: "xi-api-key")
        urlReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlReq.setValue("audio/mpeg", forHTTPHeaderField: "Accept")
        urlReq.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await session.data(for: urlReq)
        guard let http = response as? HTTPURLResponse else {
            throw ProviderError("Unexpected response from ElevenLabs.", provider: name)
        }
        if !(200...299).contains(http.statusCode) {
            var detail = ""
            if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let d = json["detail"] as? [String: Any] {
                detail = (d["message"] as? String) ?? (d["status"] as? String) ?? ""
            }
            let suffix = detail.isEmpty ? "" : ": \(detail)"
            throw ProviderError("Speech synthesis failed (HTTP \(http.statusCode)\(suffix))", provider: name, status: http.statusCode)
        }
        guard !data.isEmpty else {
            throw ProviderError("Speech synthesis returned no audio.", provider: name)
        }
        let durationMs = ((Double(data.count) * 8.0) / bitrateKbps).rounded()
        return TtsResult(audio: data, mimeType: "audio/mpeg", durationMs: durationMs)
    }

    func listVoices() async throws -> [VoiceOption] {
        guard !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
        var urlReq = URLRequest(url: URL(string: "https://api.elevenlabs.io/v1/voices")!)
        urlReq.timeoutInterval = 10
        urlReq.setValue(apiKey, forHTTPHeaderField: "xi-api-key")

        let (data, response) = try await session.data(for: urlReq)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw ProviderError("Could not list voices (HTTP \(status))", provider: name, status: status)
        }
        struct VoicesResponse: Decodable {
            struct Voice: Decodable { let voice_id: String; let name: String }
            let voices: [Voice]?
        }
        let decoded = try JSONDecoder().decode(VoicesResponse.self, from: data)
        return (decoded.voices ?? []).map { VoiceOption(id: $0.voice_id, name: $0.name) }
    }
}
