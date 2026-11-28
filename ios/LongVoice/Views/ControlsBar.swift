import SwiftUI

/// Bottom controls in thumb reach: Restart (new conversation) · Go live · Pause/Resume. There's no
/// Stop: asking the next question already cancels the current answer, and Pause keeps it resumable.
struct ControlsBar: View {
    @Environment(AppModel.self) private var model
    @State private var liveTaps = 0

    var body: some View {
        HStack(alignment: .top) {
            SideButton(
                label: "Restart",
                systemImage: "arrow.counterclockwise",
                enabled: !model.messages.isEmpty,
                accessibilityLabel: "New conversation"
            ) {
                model.resetSession()
            }
            Spacer()
            liveButton
            Spacer()
            pauseButton
        }
        .padding(.horizontal, 28)
        .padding(.top, 12)
        .padding(.bottom, 6)
        .background(alignment: .top) {
            Rectangle().fill(Theme.line.opacity(0.6)).frame(height: 0.5)
        }
        .background(Theme.ink.opacity(0.96))
    }

    private var liveButton: some View {
        VStack(spacing: 6) {
            Button {
                liveTaps += 1
                if model.micOn { model.endLive() } else { Task { await model.startLive() } }
            } label: {
                ZStack {
                    if model.micOn {
                        Circle().fill(Theme.sage.opacity(0.15))
                        Circle().strokeBorder(Theme.sage.opacity(0.55), lineWidth: 1)
                        Image(systemName: "xmark").font(.system(size: 26, weight: .medium)).foregroundStyle(Theme.sage)
                    } else {
                        Circle().fill(Theme.amber).shadow(color: Theme.amber.opacity(0.5), radius: 16, y: 6)
                        Image(systemName: "waveform").font(.system(size: 30, weight: .semibold)).foregroundStyle(Theme.ink)
                    }
                }
                .frame(width: 76, height: 76)
                .contentTransition(.symbolEffect(.replace))
            }
            .buttonStyle(PressScale())
            .accessibilityLabel(model.micOn ? "End live voice session" : "Start live voice session")
            .sensoryFeedback(.impact(weight: .medium), trigger: liveTaps)

            Text(model.micOn ? "End live" : "Go live")
                .font(.caption.weight(.medium))
                .foregroundStyle(Theme.muted)
        }
    }

    @ViewBuilder private var pauseButton: some View {
        if model.state == .paused {
            SideButton(label: "Resume", systemImage: "play.fill", highlight: true) { model.resume() }
        } else if model.hasSuspended && model.resting {
            SideButton(label: "Continue", systemImage: "play.fill", highlight: true) { model.resume() }
        } else if model.resting, let stopped = model.resumableStoppedAnswer {
            // A stopped answer can be picked up again at the sentence where listening stopped.
            SideButton(label: "Resume", systemImage: "play.fill", highlight: true) { model.playFrom(stopped) }
        } else {
            SideButton(label: "Pause", systemImage: "pause.fill", enabled: model.busy) { model.pause() }
        }
    }
}

private struct SideButton: View {
    static let width: CGFloat = 72
    let label: String
    let systemImage: String
    var enabled = true
    var highlight = false
    var accessibilityLabel: String? = nil
    let action: () -> Void
    @State private var taps = 0

    var body: some View {
        Button {
            taps += 1
            action()
        } label: {
            VStack(spacing: 6) {
                Image(systemName: systemImage)
                    .font(.system(size: 19, weight: .semibold))
                    .frame(width: 56, height: 56)
                    .background(highlight ? Theme.amber.opacity(0.12) : Theme.ink2, in: Circle())
                    .overlay(Circle().strokeBorder(highlight ? Theme.amber.opacity(0.6) : Theme.line))
                    .contentTransition(.symbolEffect(.replace))
                Text(label).font(.caption.weight(.medium))
            }
            .foregroundStyle(highlight ? Theme.amber : Theme.muted)
            .frame(width: Self.width)
        }
        .buttonStyle(PressScale())
        .accessibilityLabel(accessibilityLabel ?? label)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.3)
        .sensoryFeedback(.selection, trigger: taps)
    }
}

/// Buttons squish slightly under the finger.
struct PressScale: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.9 : 1)
            .animation(.spring(duration: 0.2), value: configuration.isPressed)
    }
}
