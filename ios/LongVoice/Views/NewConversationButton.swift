import SwiftUI

/// "New conversation", shown once there is something to clear. The iPhone app is voice-only: no typing.
struct NewConversationButton: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if !model.messages.isEmpty {
            Button { model.resetSession() } label: {
                Label("New conversation", systemImage: "square.and.pencil")
                    .font(.footnote)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 40)
                    .foregroundStyle(Theme.faint)
                    .contentShape(Capsule())
            }
            .buttonStyle(PressScale())
            .padding(.bottom, 4)
        }
    }
}
