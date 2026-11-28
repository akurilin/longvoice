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
                    // Unit tests drive LocalSession directly; don't start audio or network in the host app.
                    guard !started, ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
                    started = true
                    model.start()
                }
        }
        .onChange(of: scenePhase) { _, phase in
            if started { model.scenePhaseChanged(phase) }
        }
    }
}
