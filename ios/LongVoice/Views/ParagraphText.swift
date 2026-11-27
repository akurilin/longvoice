import SwiftUI
import UIKit

/// One paragraph of an answer: heard words at full strength, the rest dimmed, and any sentence
/// tappable to hear the answer from there. A UITextView because SwiftUI's Text can't tell which
/// character was tapped.
struct ParagraphText: UIViewRepresentable {
    let paragraph: ParagraphLayout
    /// Words of the whole answer heard so far (`.max` when the answer is complete).
    let heardWords: Int
    let onTapSentence: (_ startWord: Int) -> Void
    /// Set only on the paragraph holding the spoken position: reports that position's y within the paragraph.
    var onCaret: ((CGFloat) -> Void)? = nil

    private static let fontSize: CGFloat = 18
    private static let lineHeightMultiple: CGFloat = 1.18
    private static let flashSeconds = 0.35

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = false
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.adjustsFontForContentSizeCategory = true
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.addGestureRecognizer(UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped(_:))))
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        let text = attributed()
        if view.attributedText != text { view.attributedText = text }
        if let onCaret {
            let cut = utf16Offset(afterWords: max(0, heardWords - paragraph.startWord), in: paragraph.text)
            // After layout, so the caret rect reflects the final line wrapping.
            DispatchQueue.main.async { [weak view] in
                guard let view, let pos = view.position(from: view.beginningOfDocument, offset: cut) else { return }
                view.layoutIfNeeded()
                onCaret(view.caretRect(for: pos).minY)
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let width = proposal.width ?? uiView.window?.windowScene?.screen.bounds.width ?? 360
        let fit = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        return CGSize(width: width, height: ceil(fit.height))
    }

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    private func attributed() -> NSAttributedString {
        let style = NSMutableParagraphStyle()
        style.lineHeightMultiple = Self.lineHeightMultiple
        let full = NSMutableAttributedString(string: paragraph.text, attributes: [
            .font: Theme.serif(size: Self.fontSize),
            .foregroundColor: Theme.uiCream,
            .paragraphStyle: style,
        ])
        let local = max(0, min(paragraph.wordCount, heardWords - paragraph.startWord))
        if local < paragraph.wordCount {
            let cut = utf16Offset(afterWords: local, in: paragraph.text)
            full.addAttribute(.foregroundColor, value: Theme.uiFaint, range: NSRange(location: cut, length: full.length - cut))
        }
        return full
    }

    final class Coordinator: NSObject {
        var parent: ParagraphText
        private let haptic = UIImpactFeedbackGenerator(style: .light)

        init(parent: ParagraphText) { self.parent = parent }

        @objc func tapped(_ gesture: UITapGestureRecognizer) {
            guard let view = gesture.view as? UITextView,
                  let position = view.closestPosition(to: gesture.location(in: view)) else { return }
            let offset = view.offset(from: view.beginningOfDocument, to: position)
            let sentences = parent.paragraph.sentences
            guard let sentence = sentences.last(where: { $0.range.location <= offset }) ?? sentences.first else { return }
            haptic.impactOccurred()
            flash(sentence.range, in: view)
            parent.onTapSentence(sentence.startWord)
        }

        /// Briefly highlight the tapped sentence as feedback.
        private func flash(_ range: NSRange, in view: UITextView) {
            guard let original = view.attributedText, NSMaxRange(range) <= original.length else { return }
            let highlighted = NSMutableAttributedString(attributedString: original)
            highlighted.addAttribute(.backgroundColor, value: Theme.uiAmber.withAlphaComponent(0.18), range: range)
            view.attributedText = highlighted
            DispatchQueue.main.asyncAfter(deadline: .now() + ParagraphText.flashSeconds) { [weak view, weak self] in
                guard let view, let self else { return }
                view.attributedText = self.parent.attributed()
            }
        }
    }
}
