import SafariServices
import SwiftUI

/// The conversation. While an answer plays, the view keeps the spoken line in the upper part of the
/// screen; scrolling by hand stops following that answer until you tap "Follow along".
///
///   content y of spoken line = paragraph top (in the stack) + caret y (inside the paragraph's text view)
///   scroll offset            = that − 30% of the viewport height
struct TranscriptView: View {
    @Environment(AppModel.self) private var model
    /// The answer the user scrolled away from (so we stop pulling the view back to it).
    @State private var unfollowedId: String?
    @State private var safariURL: IdentifiedURL?
    @State private var position = ScrollPosition(idType: String.self)
    @State private var viewportHeight: CGFloat = 0
    /// Content y of the line being spoken in the active answer.
    @State private var spokenY: CGFloat?

    static let contentSpace = "transcript-content"
    private static let bottomId = "transcript-bottom"
    /// Keep the spoken line at this fraction of the viewport height.
    private static let followFraction: CGFloat = 0.3

    private var activeAnswer: ConversationMessage? {
        model.messages.last { $0.role == .assistant && $0.status == .streaming }
    }

    private var following: Bool { activeAnswer != nil && activeAnswer?.id != unfollowedId && model.state != .interrupted }

    var body: some View {
        ScrollView {
            // Not lazy: following needs the spoken line's exact position in whichever answer is
            // playing. A lazy stack only lays out answers near the screen and estimates the rest,
            // so after an interruption it scrolled to a guess inside the old answer and the new one
            // never got laid out to report where it was. Conversations are short enough for this.
            VStack(alignment: .leading, spacing: 22) {
                if model.messages.isEmpty && model.partial.isEmpty {
                    EmptyTranscript()
                }
                ForEach(model.messages) { m in
                    if m.role == .user {
                        UserBubble(text: m.text)
                    } else {
                        AnswerView(message: m,
                                   openSource: { safariURL = IdentifiedURL(url: $0) },
                                   onSpokenY: m.id == activeAnswer?.id ? { spokenY = $0 } : nil)
                    }
                }
                if !model.partial.isEmpty {
                    UserBubble(text: model.partial, isPartial: true)
                }
                Color.clear.frame(height: 1).id(Self.bottomId)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .coordinateSpace(.named(Self.contentSpace))
        }
        .scrollPosition($position)
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { viewportHeight = $0 }
        .onScrollPhaseChange { _, phase in
            if phase == .interacting, let id = activeAnswer?.id { unfollowedId = id }
        }
        .onChange(of: spokenY) { _, _ in if following { scrollToSpoken() } }
        .onChange(of: activeAnswer?.id) { _, id in
            // A new (or resumed) answer started: follow it unless it's the one the user left.
            if id != unfollowedId { unfollowedId = nil }
            spokenY = nil
            // Show its start right away, before its audio begins and the spoken line takes over.
            if let id, following {
                withAnimation { position.scrollTo(id: id, anchor: .top) }
            }
        }
        .onChange(of: model.messages.count) { old, new in
            // Keep a just-asked question in view. The question and its answer are usually added
            // together, so look at everything new, not just the last message.
            if new > old, model.messages.suffix(new - old).contains(where: { $0.role == .user }), activeAnswer == nil {
                withAnimation { position.scrollTo(id: Self.bottomId, anchor: .bottom) }
            }
        }
        .onChange(of: model.partial) { _, partial in
            if !partial.isEmpty && (activeAnswer == nil || model.state == .interrupted) {
                position.scrollTo(id: Self.bottomId, anchor: .bottom)
            }
        }
        .onChange(of: model.state) { old, new in
            if old == .interrupted && new == .speaking && following { scrollToSpoken() }
        }
        .overlay(alignment: .bottom) {
            if activeAnswer != nil && !following && model.state != .interrupted {
                Button {
                    unfollowedId = nil
                    scrollToSpoken()
                } label: {
                    Label("Follow along", systemImage: "arrow.down.to.line")
                        .font(.footnote.weight(.semibold))
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background(Theme.ink3, in: Capsule())
                        .overlay(Capsule().stroke(Theme.line))
                        .foregroundStyle(Theme.cream)
                }
                .padding(.bottom, 10)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: following)
        .sheet(item: $safariURL) { SafariView(url: $0.url).ignoresSafeArea() }
    }

    private func scrollToSpoken() {
        guard let y = spokenY else { return }
        withAnimation(.easeOut(duration: 0.35)) {
            position.scrollTo(y: max(0, y - viewportHeight * Self.followFraction))
        }
    }
}

private struct EmptyTranscript: View {
    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "waveform.and.mic")
                .font(.system(size: 30, weight: .light))
                .foregroundStyle(Theme.faint)
            Text("Ask something you'd like to really understand. Answers are long-form and spoken; interrupt any time with a follow-up, or say \u{201C}pause\u{201D} and \u{201C}continue\u{201D}.")
                .font(.subheadline)
                .multilineTextAlignment(.center)
                .foregroundStyle(Theme.faint)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 24)
        .padding(.top, 28)
    }
}

private struct UserBubble: View {
    let text: String
    var isPartial = false

    var body: some View {
        HStack {
            Spacer(minLength: 48)
            Text(text)
                .font(.body)
                .italic(isPartial)
                .foregroundStyle(isPartial ? Theme.muted : Theme.cream)
                .padding(.horizontal, 15)
                .padding(.vertical, 10)
                .background {
                    let shape = UnevenRoundedRectangle(topLeadingRadius: 20, bottomLeadingRadius: 20, bottomTrailingRadius: 6, topTrailingRadius: 20)
                    if isPartial {
                        shape.strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                    } else {
                        shape.fill(Theme.ink3)
                    }
                }
                .contextMenu {
                    if !isPartial { Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = text } }
                }
        }
    }
}

private struct AnswerView: View {
    @Environment(AppModel.self) private var model
    let message: ConversationMessage
    let openSource: (URL) -> Void
    /// Set while this answer is the one playing.
    var onSpokenY: ((CGFloat) -> Void)?
    @State private var paragraphTops: [Int: CGFloat] = [:]
    @State private var caret: (paragraph: Int, y: CGFloat)?

    private var tag: (String, Color)? {
        switch message.status {
        case .suspended: ("On hold", Theme.amber)
        case .interrupted: ("Stopped", Theme.faint)
        case .failed: ("Cut off", Theme.faint)
        default: nil
        }
    }

    private func reportSpoken() {
        guard let onSpokenY, let caret, let top = paragraphTops[caret.paragraph] else { return }
        onSpokenY(top + caret.y)
    }

    var body: some View {
        let display = cleanDisplayText(message.text)
        let paragraphs = layoutParagraphs(display)
        let heard = message.status == .complete ? Int.max : countWords(message.heardText ?? "")

        VStack(alignment: .leading, spacing: 10) {
            if tag != nil || message.kind == "clarification" {
                HStack(spacing: 8) {
                    if message.kind == "clarification" { Text("Follow-up").foregroundStyle(Theme.sage) }
                    if let (label, color) = tag { Text(label).foregroundStyle(color) }
                }
                .font(.caption2.weight(.semibold))
                .textCase(.uppercase)
                .tracking(0.8)
            }
            if paragraphs.isEmpty {
                Text("…").font(.title3).italic().foregroundStyle(Theme.faint)
            }
            ForEach(paragraphs) { p in
                let holdsSpoken = onSpokenY != nil && heard >= p.startWord && heard < p.startWord + p.wordCount
                ParagraphText(paragraph: p, heardWords: heard,
                              onTapSentence: { model.playFrom(message.id, wordIndex: $0) },
                              onCaret: holdsSpoken ? { y in
                                  caret = (p.id, y)
                                  reportSpoken()
                              } : nil)
                .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .named(TranscriptView.contentSpace)).minY }) { top in
                    paragraphTops[p.id] = top
                    if caret?.paragraph == p.id { reportSpoken() }
                }
            }
            if let sources = message.sources, !sources.isEmpty {
                SourceChips(sources: sources, open: openSource)
            }
        }
        .contextMenu {
            Button("Play from the beginning", systemImage: "play") { model.playFrom(message.id, wordIndex: 0) }
            if countWords(message.heardText ?? "") < countWords(message.text) && message.status != .streaming {
                Button("Resume where I stopped", systemImage: "play.circle") { model.playFrom(message.id) }
            }
            Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = display }
        }
    }
}

private struct SourceChips: View {
    let sources: [SourceCitation]
    let open: (URL) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(sources, id: \.url) { source in
                    Button {
                        if let url = URL(string: source.url) { open(url) }
                    } label: {
                        Label(sourceLabel(source), systemImage: "link")
                            .labelStyle(.titleAndIcon)
                            .font(.caption)
                            .lineLimit(1)
                            .frame(maxWidth: 220)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Theme.ink2, in: Capsule())
                            .overlay(Capsule().stroke(Theme.line))
                            .foregroundStyle(Theme.muted)
                    }
                }
            }
        }
        .scrollClipDisabled()
    }
}

struct IdentifiedURL: Identifiable {
    let url: URL
    var id: String { url.absoluteString }
}

/// Sources open in an in-app Safari sheet, so listening carries on underneath.
struct SafariView: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> SFSafariViewController {
        let vc = SFSafariViewController(url: url)
        vc.preferredControlTintColor = Theme.uiAmber
        vc.preferredBarTintColor = UIColor(Theme.ink2)
        return vc
    }
    func updateUIViewController(_ vc: SFSafariViewController, context: Context) {}
}
