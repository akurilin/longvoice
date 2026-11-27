import SwiftUI

@main
struct LongVoiceApp: App {
    @State private var model = AppModel()
    @State private var started = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environment(model)
                .preferredColorScheme(.dark)
                .tint(Theme.amber)
                .onAppear {
                    guard !started else { return }
                    started = true
                    model.start()
                }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active && started { model.becameActive() }
        }
    }
}
