import SwiftUI

/// The single screen:
///
///   ┌───────────────────────────────┐
///   │                 George ▾ 1× ⚙ │  header: voice + speed menus
///   │ ◉ Speaking…                   │  status (compact; a big orb when the transcript is hidden)
///   │   Speak any time to interrupt │
///   │ [banners]                     │
///   │ transcript (tap a sentence)   │
///   │       New conversation        │
///   │           ◎ Go live   ❚❚     │  controls in thumb reach
///   └───────────────────────────────┘
struct ContentView: View {
    @Environment(AppModel.self) private var model
    @State private var settingsOpen = false
    @State private var composerOpen = false

    var body: some View {
        VStack(spacing: 0) {
            header
            if model.showTranscript {
                compactStatus
                Banners()
                TranscriptView()
            } else {
                Spacer()
                heroStatus
                Banners().padding(.top, 16)
                Spacer()
            }
            if composerOpen {
                Composer { composerOpen = false }
            } else {
                NewConversationButton()
            }
            ControlsBar()
        }
        .background(Theme.ink.ignoresSafeArea())
        .foregroundStyle(Theme.cream)
        .overlay(alignment: .top) { noticeToast }
        .sheet(isPresented: $settingsOpen) {
            SettingsView()
                .presentationDetents([.large])
                .presentationBackground(Theme.ink2)
        }
    }

    // MARK: - Header

    private var header: some View {
        HStack(spacing: 8) {
            Button { withAnimation(.snappy) { composerOpen.toggle() } } label: {
                Image(systemName: composerOpen ? "keyboard.chevron.compact.down" : "keyboard")
                    .font(.system(size: 18))
                    .frame(width: 40, height: 40)
            }
            .foregroundStyle(composerOpen ? Theme.amber : Theme.muted)
            .accessibilityLabel(composerOpen ? "Hide keyboard" : "Type a message")
            Spacer()
            voiceMenu
            speedMenu
            Button { settingsOpen = true } label: {
                Image(systemName: "gearshape").font(.system(size: 18)).frame(width: 40, height: 40)
            }
            .foregroundStyle(Theme.muted)
            .accessibilityLabel("Settings")
        }
        .padding(.horizontal, 10)
        .frame(height: 50)
    }

    @ViewBuilder private var voiceMenu: some View {
        if let voices = model.config?.voices, voices.count > 1, let settings = model.settings {
            Menu {
                Picker("Voice", selection: Binding(get: { settings.voiceId }, set: { model.updateSettings(SettingsPatch(voiceId: $0)) })) {
                    ForEach(voices) { v in
                        let (name, description) = splitVoiceName(v.name)
                        // Menus show the second Text as a subtitle.
                        VStack {
                            Text(name)
                            if !description.isEmpty { Text(description) }
                        }
                        .tag(v.id)
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(voices.first { $0.id == settings.voiceId }.map { splitVoiceName($0.name).name } ?? "Voice")
                        .lineLimit(1)
                    Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold))
                }
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 11)
                .frame(height: 32)
                .frame(maxWidth: 160)
                .background(Theme.ink2, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.line))
                .foregroundStyle(Theme.muted)
            }
            .accessibilityLabel("Voice")
        }
    }

    @ViewBuilder private var speedMenu: some View {
        if let settings = model.settings {
            let boosted = settings.playbackSpeed > 1
            Menu {
                Picker("Playback speed", selection: Binding(get: { settings.playbackSpeed }, set: { model.updateSettings(SettingsPatch(playbackSpeed: $0)) })) {
                    ForEach(playbackSpeeds, id: \.self) { Text(formatSpeed($0)).tag($0) }
                }
            } label: {
                Text(formatSpeed(settings.playbackSpeed))
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .padding(.horizontal, 11)
                    .frame(height: 32)
                    .background(boosted ? Theme.amber.opacity(0.15) : Theme.ink2, in: Capsule())
                    .overlay(Capsule().strokeBorder(boosted ? Theme.amber.opacity(0.5) : Theme.line))
                    .foregroundStyle(boosted ? Theme.amber : Theme.muted)
            }
            .accessibilityLabel("Playback speed \(formatSpeed(settings.playbackSpeed))")
        }
    }

    // MARK: - Status

    private var title: String { model.searching ? "Searching the web…" : model.state.label }

    /// With the transcript on, a slim status row leaves the screen to the answer.
    private var compactStatus: some View {
        HStack(spacing: 14) {
            StatusOrb(state: model.state, micOn: model.micOn, level: model.level, size: 56)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline)
                let sub = subtitle
                if !sub.isEmpty {
                    Text(sub).font(.subheadline).foregroundStyle(Theme.muted).lineLimit(2)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 10)
        .animation(.easeInOut(duration: 0.25), value: title)
        .accessibilityElement(children: .combine)
    }

    /// With the transcript off, a big calm orb to glance at.
    private var heroStatus: some View {
        VStack(spacing: 14) {
            StatusOrb(state: model.state, micOn: model.micOn, level: model.level, size: 190)
            Text(title).font(.title2.weight(.medium))
            Text(model.partial.isEmpty ? subtitle : "\u{201C}\(model.partial)\u{201D}")
                .font(.subheadline)
                .foregroundStyle(Theme.muted)
                .multilineTextAlignment(.center)
                .frame(minHeight: 40, alignment: .top)
                .padding(.horizontal, 40)
        }
        .accessibilityElement(children: .combine)
    }

    /// Port of `subtitle()` in web/src/App.tsx.
    private var subtitle: String {
        if model.searching { return "Checking current sources." }
        let stopped = model.resumableStoppedAnswer != nil && !model.hasSuspended
        switch model.state {
        case .idle:
            if model.hasSuspended { return "An earlier answer is on hold. Tap Continue to resume it." }
            if stopped { return "Tap Resume, or tap any sentence to hear it from there." }
            return model.micOn ? "" : "Tap Go live, then speak naturally."
        case .listening:
            if stopped { return "Ask a question, or tap Resume to hear the rest." }
            return model.hasSuspended ? "An earlier answer is on hold. Say \u{201C}continue\u{201D} to resume it." : "Ask a question. Take your time."
        case .processing: return "Working through your question."
        case .generating, .interrupted: return ""
        case .speaking: return model.micOn ? "Speak any time to interrupt." : ""
        case .paused: return model.micOn ? "Say \u{201C}continue\u{201D} or tap Resume." : "Tap Resume to continue."
        case .error: return model.error?.message ?? ""
        }
    }

    @ViewBuilder private var noticeToast: some View {
        if let notice = model.notice {
            Text(notice)
                .font(.footnote)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(.ultraThinMaterial, in: Capsule())
                .padding(.horizontal, 24)
                .padding(.top, 6)
                .transition(.move(edge: .top).combined(with: .opacity))
                .animation(.snappy, value: model.notice)
        }
    }
}

/// Typed input: for noisy places, when the mic is off, and for driving the app in the simulator.
/// Sending works like saying it: a question when nothing is playing, an interruption otherwise.
private struct Composer: View {
    @Environment(AppModel.self) private var model
    @State private var text = ""
    @FocusState private var focused: Bool
    let onClose: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            // Single line so Return sends (a vertical field would insert a newline instead).
            TextField("Type a question or follow-up", text: $text)
                .focused($focused)
                .submitLabel(.send)
                .onSubmit(send)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Theme.ink2, in: RoundedRectangle(cornerRadius: 18))
                .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Theme.line))
                .accessibilityIdentifier("composer-field")
            Button(action: send) {
                Image(systemName: "arrow.up")
                    .font(.system(size: 16, weight: .bold))
                    .frame(width: 38, height: 38)
                    .background(Theme.amber, in: Circle())
                    .foregroundStyle(Theme.ink)
            }
            .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("Send")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .onAppear { focused = true }
    }

    private func send() {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        model.submitText(t)
        text = ""
        focused = false
        onClose()
    }
}
