import SwiftUI
import UIKit

/// The same warm, low-light palette as the web app (web/src/index.css), made for listening in the dark.
enum Theme {
    static let ink = Color(hex: 0x14120F)
    static let ink2 = Color(hex: 0x1C1A16)
    static let ink3 = Color(hex: 0x27241E)
    static let line = Color(hex: 0x3A352C)
    static let cream = Color(hex: 0xEFE6D6)
    static let muted = Color(hex: 0xA39A89)
    static let faint = Color(hex: 0x6E665A)
    static let amber = Color(hex: 0xE8B46A)
    static let sage = Color(hex: 0x9CC3A5)
    static let rose = Color(hex: 0xE58F7F)

    static let uiCream = UIColor(cream)
    static let uiFaint = UIColor(faint)
    static let uiAmber = UIColor(amber)

    /// Answers are set in a book face, scaled with the reader's Dynamic Type size.
    static func serif(size: CGFloat, relativeTo style: UIFont.TextStyle = .body) -> UIFont {
        let base = UIFont(name: "IowanOldStyle-Roman", size: size) ?? .systemFont(ofSize: size)
        return UIFontMetrics(forTextStyle: style).scaledFont(for: base)
    }
}

extension Color {
    init(hex: UInt32) {
        self.init(.sRGB,
                  red: Double((hex >> 16) & 0xFF) / 255,
                  green: Double((hex >> 8) & 0xFF) / 255,
                  blue: Double(hex & 0xFF) / 255)
    }
}

extension SessionState {
    var label: String {
        switch self {
        case .idle: "Ready"
        case .listening: "Listening…"
        case .processing: "Thinking…"
        case .generating: "Preparing response…"
        case .speaking: "Speaking…"
        case .paused: "Paused"
        case .interrupted: "Listening to follow-up…"
        case .error: "Something went wrong"
        }
    }

    var color: Color {
        switch self {
        case .idle: Theme.faint
        case .listening, .interrupted: Theme.sage
        case .processing, .generating, .speaking: Theme.amber
        case .paused: Theme.muted
        case .error: Theme.rose
        }
    }
}

func formatSpeed(_ speed: Double) -> String {
    speed == speed.rounded() ? "\(Int(speed))×" : "\(speed)×"
}
