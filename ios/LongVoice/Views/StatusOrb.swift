import SwiftUI

/// The glowing status indicator: ripples while speaking, a spinning arc while thinking,
/// and a core that swells with your voice while listening.
struct StatusOrb: View {
    let state: SessionState
    let micOn: Bool
    let level: Float
    var size: CGFloat = 132

    /// Mic RMS is small (speech ≈ 0.02–0.1); scale it up so normal talking visibly moves the core.
    private static let levelGain: Float = 9
    private static let maxSwell: CGFloat = 0.35
    private static let rippleSeconds = 2.2

    private var listening: Bool { (state == .listening || state == .interrupted) && micOn }

    var body: some View {
        let color = state.color
        TimelineView(.animation(paused: !(state == .speaking || state == .processing || state == .generating || listening))) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            ZStack {
                if state == .speaking {
                    // Two staggered ripples expanding outwards.
                    ForEach(0..<2, id: \.self) { i in
                        let phase = ((t / Self.rippleSeconds) + Double(i) * 0.5).truncatingRemainder(dividingBy: 1)
                        Circle()
                            .stroke(color, lineWidth: 1)
                            .scaleEffect(0.55 + phase * 0.6)
                            .opacity(0.7 * (1 - phase))
                    }
                }
                if state == .processing || state == .generating {
                    let speed = state == .processing ? 0.9 : 1.6
                    Circle()
                        .trim(from: 0, to: state == .processing ? 0.25 : 0.5)
                        .stroke(color, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                        .rotationEffect(.degrees((t * 360 * speed).truncatingRemainder(dividingBy: 360)))
                        .padding(4)
                }
                if listening {
                    let breathe = (sin(t * 2 * .pi / 3) + 1) / 2
                    Circle()
                        .stroke(color.opacity(0.5 + 0.3 * breathe), lineWidth: 1)
                        .padding(size * 0.1)
                        .scaleEffect(0.96 + 0.04 * breathe)
                }
                core(color: color)
                if state == .paused {
                    HStack(spacing: size * 0.05) {
                        ForEach(0..<2, id: \.self) { _ in
                            RoundedRectangle(cornerRadius: 2).fill(Theme.ink).frame(width: size * 0.05, height: size * 0.16)
                        }
                    }
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func core(color: Color) -> some View {
        let swell = listening ? CGFloat(min(1, level * Self.levelGain)) * Self.maxSwell : 0
        let opacity: Double = state == .idle ? 0.35 : state == .paused ? 0.5 : 0.9
        return Circle()
            .fill(color)
            .frame(width: size * 0.42, height: size * 0.42)
            .opacity(opacity)
            .shadow(color: state == .idle ? .clear : color.opacity(0.35), radius: size * 0.18)
            .scaleEffect(1 + swell)
            .animation(.linear(duration: 0.08), value: swell)
            .animation(.easeInOut(duration: 0.5), value: state)
    }
}
