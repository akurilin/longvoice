import SwiftUI

/// Native settings sheet. All settings and provider credentials live directly in the app.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    private static let depthHints: [ResponseDepth: String] = [
        .brief: "~30 s", .standard: "~2 min", .deep: "~5 min", .extended: "no limit",
    ]
    private static let effortLabels = [
        "default": "Model default", "none": "None", "low": "Low", "medium": "Medium", "high": "High", "xhigh": "Extra high",
    ]

    var body: some View {
        NavigationStack {
            Form {
                if let settings = model.settings, let config = model.config {
                    answerSections(settings, config)
                }
                speechSection
                credentialsSection
                if let config = model.config {
                    aboutSection(config)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.ink2)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }

    @ViewBuilder
    private func answerSections(_ s: SessionSettings, _ config: ClientConfig) -> some View {
        Section {
            Picker("Response depth", selection: binding(s.depth) { SettingsPatch(depth: $0) }) {
                ForEach(ResponseDepth.allCases) { Text($0.rawValue.capitalized).tag($0) }
            }
            .pickerStyle(.segmented)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())
        } header: {
            Text("Response depth")
        } footer: {
            Text("About \(Self.depthHints[s.depth] ?? "") of speech for questions that warrant it. Simple questions still get short answers.")
        }

        Section("Playback speed") {
            Picker("Playback speed", selection: binding(s.playbackSpeed) { SettingsPatch(playbackSpeed: $0) }) {
                ForEach(playbackSpeeds, id: \.self) { Text(formatSpeed($0)).tag($0) }
            }
            .pickerStyle(.segmented)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())
        }

        Section {
            NavigationLink {
                VoicePicker(selected: s.voiceId, voices: config.voices) { model.updateSettings(SettingsPatch(voiceId: $0)) }
            } label: {
                LabeledContent("Voice", value: config.voices.first { $0.id == s.voiceId }.map { splitVoiceName($0.name).name } ?? "Current voice")
            }
            Picker("Reasoning model", selection: binding(s.model) { SettingsPatch(model: $0) }) {
                ForEach(config.models, id: \.self) { Text($0).tag($0) }
            }
            Picker("Reasoning effort", selection: binding(s.reasoningEffort) { SettingsPatch(reasoningEffort: $0) }) {
                ForEach(config.reasoningEfforts, id: \.self) { Text(Self.effortLabels[$0] ?? $0).tag($0) }
            }
        } footer: {
            Text("Higher effort can improve answers to hard questions but takes longer to start. Not every model supports every level.")
        }

        voiceModelSection

        Section {
            Toggle(isOn: binding(s.webSearch) { SettingsPatch(webSearch: $0) }) {
                Text("Web search")
                Text("Search the web for recent developments and current facts.")
            }
            Toggle(isOn: binding(s.showTranscript) { SettingsPatch(showTranscript: $0) }) {
                Text("Show transcript")
                Text("Hide it to keep the screen calm while listening.")
            }
        }
        .tint(Theme.amber)
    }

    private var voiceModelSection: some View {
        Section {
            Picker("Voice quality", selection: Binding(get: { model.voiceModel }, set: { model.setVoiceModel($0) })) {
                ForEach(VoiceModel.allCases) { m in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(m.label)
                        Text("\(m.summary) \(m.halfPrice ? "Half price." : "Standard price.")")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                    .tag(m)
                }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } header: {
            Text("Voice quality")
        } footer: {
            Text("ElevenLabs model used to read answers aloud. Half-price models cost $0.04 per 1,000 characters on the API, standard ones $0.08. Takes effect from the next sentence.")
        }
    }

    private var speechSection: some View {
        Section {
            Picker("Speech recognition", selection: Binding(get: { model.sttEngine }, set: { model.setSttEngine($0) })) {
                ForEach(SttEngine.allCases) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())
        } header: {
            Text("Speech recognition")
        } footer: {
            Text(speechFooter)
        }
    }

    private var speechFooter: String {
        switch model.sttEngine {
        case .assemblyAi:
            return "AssemblyAI streams your voice to the cloud. It's usually the most accurate and best at telling when you've finished talking."
        case .apple:
            let base = "Apple's built-in recognizer runs on your iPhone: no API key, and it works offline. It decides you've finished after a short pause."
            switch model.onDeviceSpeechStatus {
            case .unknown, .ready: return base
            case .preparing: return base + " Getting the speech model ready…"
            case let .failed(message): return base + " " + message
            }
        }
    }

    private var credentialsSection: some View {
        Section {
            keyRow("OpenAI", configured: model.hasOpenAiKey)
            if model.sttEngine == .assemblyAi || model.hasAssemblyAiKey {
                keyRow("AssemblyAI", configured: model.hasAssemblyAiKey)
            }
            keyRow("ElevenLabs", configured: model.hasElevenLabsKey)
            NavigationLink("Override API keys") {
                ApiKeysView()
            }
        } header: {
            Text("API Keys")
        } footer: {
            Text("Keys from .env are bundled into the app at build time so no external server is needed.")
        }
    }

    private func keyRow(_ name: String, configured: Bool) -> some View {
        LabeledContent(name) {
            if configured {
                Label("Configured", systemImage: "checkmark.circle.fill").foregroundStyle(Theme.sage)
            } else {
                Label("Missing", systemImage: "exclamationmark.triangle.fill").foregroundStyle(Theme.rose)
            }
        }
    }

    private func aboutSection(_ config: ClientConfig) -> some View {
        Section {
        } footer: {
            VStack(alignment: .leading, spacing: 8) {
                Text("This app talks directly to AI providers (speech recognition: \(config.providers.stt); reasoning: \(config.providers.llm); voice: \(config.providers.tts)). Audio is not recorded or stored, and the transcript lives only in memory for this session.")
                if let last = model.metrics.last {
                    Text("Last response: first text \(fmt(last.firstTokenMs)), first audio ready \(fmt(last.firstAudioReadyMs)), playback started \(fmt(last.firstAudioPlayedMs)) after you finished speaking.")
                }
            }
        }
    }

    private func fmt(_ ms: Double?) -> String {
        ms.map { String(format: "%.1f s", $0 / 1_000) } ?? "—"
    }

    private func binding<T>(_ value: T, _ patch: @escaping (T) -> SettingsPatch) -> Binding<T> {
        Binding(get: { value }, set: { model.updateSettings(patch($0)) })
    }
}

private struct ApiKeysView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    @State private var openai = UserDefaults.standard.string(forKey: LocalAppConfig.OverrideKeys.openaiApiKey) ?? ""
    @State private var assemblyai = UserDefaults.standard.string(forKey: LocalAppConfig.OverrideKeys.assemblyaiApiKey) ?? ""
    @State private var elevenlabs = UserDefaults.standard.string(forKey: LocalAppConfig.OverrideKeys.elevenlabsApiKey) ?? ""

    var body: some View {
        Form {
            Section {
                SecureField("OpenAI API key", text: $openai)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("AssemblyAI API key", text: $assemblyai)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("ElevenLabs API key", text: $elevenlabs)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            } footer: {
                Text("Leave a field blank to use the key bundled from .env at build time.")
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.ink2)
        .navigationTitle("API Keys")
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Save") {
                    model.saveApiKeyOverrides(openai: openai, assemblyai: assemblyai, elevenlabs: elevenlabs)
                    dismiss()
                }
            }
        }
    }
}

private struct VoicePicker: View {
    let selected: String
    let voices: [VoiceOption]
    let choose: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List(voices) { voice in
            let (name, description) = splitVoiceName(voice.name)
            Button {
                choose(voice.id)
                dismiss()
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(name).foregroundStyle(Theme.cream)
                        if !description.isEmpty { Text(description).font(.caption).foregroundStyle(Theme.faint) }
                    }
                    Spacer()
                    if voice.id == selected { Image(systemName: "checkmark").foregroundStyle(Theme.amber) }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.ink2)
        .navigationTitle("Voice")
    }
}
