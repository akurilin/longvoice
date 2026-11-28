import Foundation

/// AssemblyAI v3 streaming STT directly from iOS via `URLSessionWebSocketTask`.
/// Port of `server/providers/assemblyai.ts`.
final class AssemblyAiStt: SttProvider {
    let name = "assemblyai"

    private static let streamingURL = "wss://streaming.assemblyai.com/v3/ws"
    private static let sampleRate = 16_000
    private static let encoding = "pcm_s16le"
    private static let terminateGraceSeconds: TimeInterval = 2.0
    private static let maxAudioInFlight = 20

    private let apiKey: String
    private let speechModel: String
    private let mode: String
    private let minTurnSilenceMs: Int?
    private let maxTurnSilenceMs: Int?

    init(apiKey: String, speechModel: String, mode: String, minTurnSilenceMs: Int?, maxTurnSilenceMs: Int?) {
        self.apiKey = apiKey
        self.speechModel = speechModel
        self.mode = mode
        self.minTurnSilenceMs = minTurnSilenceMs
        self.maxTurnSilenceMs = maxTurnSilenceMs
    }

    func open(events: SttEvents) async throws -> SttStream {
        guard !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ProviderError("AssemblyAI API key is missing.", provider: name)
        }
        var comps = URLComponents(string: Self.streamingURL)!
        var items = [
            URLQueryItem(name: "speech_model", value: speechModel),
            URLQueryItem(name: "sample_rate", value: String(Self.sampleRate)),
            URLQueryItem(name: "encoding", value: Self.encoding),
            URLQueryItem(name: "mode", value: mode),
        ]
        if let minTurnSilenceMs {
            items.append(URLQueryItem(name: "min_turn_silence", value: String(minTurnSilenceMs)))
        }
        if let maxTurnSilenceMs {
            items.append(URLQueryItem(name: "max_turn_silence", value: String(maxTurnSilenceMs)))
        }
        comps.queryItems = items

        var request = URLRequest(url: comps.url!)
        request.setValue(apiKey, forHTTPHeaderField: "Authorization")

        let connection = AssemblyAiStreamConnection(request: request, providerName: name, events: events)
        try await connection.connect()
        return connection
    }
}

private final class AssemblyAiStreamConnection: NSObject, SttStream, URLSessionWebSocketDelegate {
    private static let terminateGraceSeconds: TimeInterval = 2.0
    private static let pingIntervalSeconds: TimeInterval = 20.0
    private static let maxAudioInFlight = 20

    private let request: URLRequest
    private let providerName: String
    private let events: SttEvents
    private var session: URLSession!
    private var task: URLSessionWebSocketTask?

    private var begun = false
    private var closedByUs = false
    private var lastError: String?
    private var audioInFlight = 0
    private var pingTimer: Timer?
    private var openContinuation: CheckedContinuation<Void, Error>?

    init(request: URLRequest, providerName: String, events: SttEvents) {
        self.request = request
        self.providerName = providerName
        self.events = events
        super.init()
        self.session = URLSession(configuration: .default, delegate: self, delegateQueue: .main)
    }

    func connect() async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            DispatchQueue.main.async {
                self.openContinuation = cont
                let ws = self.session.webSocketTask(with: self.request)
                self.task = ws
                ws.resume()
                self.receive(on: ws)
            }
        }
    }

    func sendAudio(_ pcm: Data) {
        DispatchQueue.main.async {
            guard self.begun, !self.closedByUs, let ws = self.task, self.audioInFlight < Self.maxAudioInFlight else { return }
            self.audioInFlight += 1
            ws.send(.data(pcm)) { [weak self] _ in
                DispatchQueue.main.async {
                    self?.audioInFlight = max(0, (self?.audioInFlight ?? 1) - 1)
                }
            }
        }
    }

    func close() {
        DispatchQueue.main.async {
            guard !self.closedByUs else { return }
            self.closedByUs = true
            self.stopPing()
            let ws = self.task
            if let ws {
                ws.send(.string(#"{"type":"Terminate"}"#)) { _ in }
                DispatchQueue.main.asyncAfter(deadline: .now() + Self.terminateGraceSeconds) { [weak self] in
                    ws.cancel(with: .normalClosure, reason: nil)
                    self?.session?.invalidateAndCancel()
                }
            } else {
                self.session?.invalidateAndCancel()
            }
            if let cont = self.openContinuation {
                self.openContinuation = nil
                cont.resume(throwing: CancellationError())
            }
        }
    }

    private func startPing(on ws: URLSessionWebSocketTask) {
        stopPing()
        pingTimer = Timer.scheduledTimer(withTimeInterval: Self.pingIntervalSeconds, repeats: true) { [weak self, weak ws] _ in
            guard let self, let ws, self.task === ws, !self.closedByUs else { return }
            ws.sendPing { [weak self, weak ws] err in
                guard let err else { return }
                DispatchQueue.main.async {
                    guard let self, let ws, self.task === ws, !self.closedByUs else { return }
                    self.lastError = self.lastError ?? err.localizedDescription
                    ws.cancel(with: .goingAway, reason: nil)
                    self.handleClosed(detail: self.lastError ?? "ping failed")
                }
            }
        }
    }

    private func stopPing() {
        pingTimer?.invalidate()
        pingTimer = nil
    }

    // MARK: - Receive loop (main queue)

    private func receive(on ws: URLSessionWebSocketTask) {
        ws.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.task === ws else { return }
                switch result {
                case let .success(.string(text)):
                    self.handleText(text)
                    if !self.closedByUs { self.receive(on: ws) }
                case .success:
                    if !self.closedByUs { self.receive(on: ws) }
                case let .failure(err):
                    if self.lastError == nil { self.lastError = err.localizedDescription }
                    self.handleClosed(detail: self.lastError ?? err.localizedDescription)
                }
            }
        }
    }

    private func handleText(_ text: String) {
        guard let data = text.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = json["type"] as? String else { return }

        switch type {
        case "Begin":
            begun = true
            if let ws = task { startPing(on: ws) }
            if let cont = openContinuation {
                openContinuation = nil
                cont.resume()
            }
        case "SpeechStarted":
            events.onSpeechStarted?()
        case "Turn":
            let transcript = (json["transcript"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let endOfTurn = (json["end_of_turn"] as? Bool) ?? false
            if endOfTurn {
                if !transcript.isEmpty { events.onFinal(transcript) }
                events.onEndOfTurn()
            } else if !transcript.isEmpty {
                events.onPartial(transcript)
            }
        case "Error":
            if let msg = json["error"] as? String {
                lastError = msg
            }
        case "Termination":
            break
        default:
            break
        }
    }

    private func handleClosed(detail: String) {
        stopPing()
        task = nil
        session?.finishTasksAndInvalidate()
        if !begun {
            if let cont = openContinuation {
                openContinuation = nil
                cont.resume(throwing: ProviderError("Speech recognition connection failed: \(detail)", provider: providerName))
            }
        } else if !closedByUs {
            closedByUs = true
            events.onError(ProviderError("Speech recognition connection closed: \(detail)", provider: providerName))
        }
    }

    // MARK: - URLSessionWebSocketDelegate (main queue)

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        let reasonStr = reason.flatMap { String(data: $0, encoding: .utf8) }
        let detail = lastError ?? (reasonStr?.isEmpty == false ? reasonStr! : "code \(closeCode.rawValue)")
        handleClosed(detail: detail)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let response = task.response as? HTTPURLResponse, response.statusCode >= 400 {
            let detail = "HTTP \(response.statusCode)"
            if !begun, let cont = openContinuation {
                openContinuation = nil
                self.task = nil
                session.finishTasksAndInvalidate()
                cont.resume(throwing: ProviderError("Speech recognition rejected the connection (\(detail))", provider: providerName, status: response.statusCode))
                return
            }
            lastError = lastError ?? detail
        }
        if let error {
            lastError = lastError ?? error.localizedDescription
        }
        if self.task != nil {
            handleClosed(detail: lastError ?? "closed")
        }
    }
}
