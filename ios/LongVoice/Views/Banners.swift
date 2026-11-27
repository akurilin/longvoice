import SwiftUI

/// Error banner shown under the status.
struct Banners: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(spacing: 8) {
            if let error = model.error {
                card {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .top) {
                            Text(error.message).font(.subheadline.weight(.semibold))
                            Spacer()
                            Button { model.dismissError() } label: {
                                Image(systemName: "xmark").font(.caption.weight(.bold)).padding(6)
                            }
                            .foregroundStyle(Theme.muted)
                            .accessibilityLabel("Dismiss")
                        }
                        if let help = error.help {
                            Text(help).font(.caption).foregroundStyle(Theme.muted)
                        }
                        HStack(spacing: 8) {
                            if error.offersSystemSettings, let url = URL(string: UIApplication.openSettingsURLString) {
                                action("Open Settings", systemImage: "gear") { openURL(url) }
                            }
                            if error.retryable {
                                action("Retry", systemImage: "arrow.clockwise", filled: !error.offersSystemSettings) { model.retry() }
                            }
                        }
                        .padding(.top, 6)
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .animation(.snappy, value: model.error)
    }

    private func card<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .foregroundStyle(Theme.cream)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.rose.opacity(0.1), in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Theme.rose.opacity(0.4)))
            .transition(.move(edge: .top).combined(with: .opacity))
    }

    private func action(_ title: String, systemImage: String, filled: Bool = true, run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Label(title, systemImage: systemImage)
                .font(.footnote.weight(.semibold))
                .padding(.horizontal, 14)
                .frame(minHeight: 36)
                .background(filled ? Theme.rose.opacity(0.22) : .clear, in: Capsule())
                .overlay(Capsule().strokeBorder(filled ? .clear : Theme.rose.opacity(0.4)))
        }
        .buttonStyle(PressScale())
    }
}
