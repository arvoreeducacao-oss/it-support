import AppKit
import CoreGraphics
import LocalAuthentication

final class PromptController: NSObject {
    private static let accessoryWidth: CGFloat = 280

    private let prompt: DaemonMessage
    private let link: DaemonLink
    private var alert: NSAlert?
    private var timer: Timer?
    private var context: LAContext?
    private var unlockObserver: NSObjectProtocol?
    private var finished = false
    var onFinish: (() -> Void)?

    init(prompt: DaemonMessage, link: DaemonLink) {
        self.prompt = prompt
        self.link = link
    }

    private var minutes: Int {
        prompt.minutes ?? 30
    }

    private var expiresAt: Date {
        Date(timeIntervalSince1970: prompt.expiresAt ?? 0)
    }

    func start() {
        guard expiresAt > Date() else {
            finish("unseen")
            return
        }
        if screenIsLocked() {
            unlockObserver = DistributedNotificationCenter.default().addObserver(
                forName: NSNotification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main
            ) { [weak self] _ in
                self?.show()
            }
            schedule(at: expiresAt, answer: "unseen")
            return
        }
        show()
    }

    func dismiss() {
        guard !finished else {
            return
        }
        finished = true
        tearDown()
        onFinish?()
    }

    private func screenIsLocked() -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else {
            return false
        }
        return (session["CGSSessionScreenIsLocked"] as? Bool) ?? false
    }

    private func schedule(at date: Date, answer: String) {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: max(date.timeIntervalSinceNow, 0), repeats: false) { [weak self] _ in
            self?.finish(answer)
        }
    }

    private func label(_ text: String, font: NSFont, color: NSColor = .labelColor, alignment: NSTextAlignment = .left, width: CGFloat) -> NSTextField {
        let field = NSTextField(wrappingLabelWithString: text)
        field.font = font
        field.textColor = color
        field.alignment = alignment
        field.isSelectable = false
        return fit(field, width: width)
    }

    private func fit(_ field: NSTextField, width: CGFloat) -> NSTextField {
        field.preferredMaxLayoutWidth = width
        let size = field.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: width, height: .greatestFiniteMagnitude)) ?? .zero
        field.frame = NSRect(x: 0, y: 0, width: width, height: ceil(size.height))
        return field
    }

    private func detailLines(width: CGFloat) -> [NSTextField] {
        let small = NSFont.systemFont(ofSize: NSFont.smallSystemFontSize)
        let bold = NSFont.boldSystemFont(ofSize: NSFont.smallSystemFontSize)
        if prompt.asker == "self" {
            return [
                label(Texts.selfAccount(prompt.selfEmail ?? ""), font: bold, width: width),
                label(Texts.selfRequest(prompt.selfText ?? ""), font: small, width: width),
                label(Texts.selfExplanation, font: small, color: .secondaryLabelColor, width: width),
            ]
        }
        var lines: [NSTextField] = []
        let identity = NSMutableAttributedString(string: (prompt.operatorEmail ?? "") + " · ", attributes: [.font: bold, .foregroundColor: NSColor.labelColor])
        identity.append(NSAttributedString(string: Texts.verified, attributes: [.font: bold, .foregroundColor: NSColor.systemGreen]))
        let identityField = NSTextField(wrappingLabelWithString: "")
        identityField.attributedStringValue = identity
        identityField.isSelectable = false
        lines.append(fit(identityField, width: width))
        if let name = prompt.operatorName, !name.isEmpty {
            lines.append(label(Texts.nameFromPanel(name), font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize - 1), color: .secondaryLabelColor, width: width))
        }
        if let reason = prompt.reason, !reason.isEmpty {
            lines.append(label(Texts.reason(reason), font: small, width: width))
        }
        return lines
    }

    private func accessoryView() -> NSView {
        let width = Self.accessoryWidth
        let margins = NSSize(width: 8, height: 6)
        let spacing: CGFloat = 2
        let lines = detailLines(width: width - 2 * margins.width - 4)
        let contentHeight = lines.reduce(0) { $0 + $1.frame.height } + spacing * CGFloat(max(lines.count - 1, 0))
        let content = NSView(frame: NSRect(x: 0, y: 0, width: width - 2 * margins.width - 4, height: contentHeight))
        var top = contentHeight
        for line in lines {
            top -= line.frame.height
            line.setFrameOrigin(NSPoint(x: 0, y: top))
            content.addSubview(line)
            top -= spacing
        }
        let box = NSBox()
        box.titlePosition = .noTitle
        box.contentViewMargins = margins
        box.contentView = content
        box.sizeToFit()
        let footer = label(Texts.footer(minutes: minutes), font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize), color: .secondaryLabelColor, alignment: .center, width: width)
        let gap: CGFloat = 8
        let container = NSView(frame: NSRect(x: 0, y: 0, width: width, height: box.frame.height + gap + footer.frame.height))
        footer.setFrameOrigin(.zero)
        box.setFrameOrigin(NSPoint(x: (width - box.frame.width) / 2, y: footer.frame.height + gap))
        container.addSubview(box)
        container.addSubview(footer)
        return container
    }

    private func show() {
        guard !finished, alert == nil else {
            return
        }
        if let observer = unlockObserver {
            DistributedNotificationCenter.default().removeObserver(observer)
            unlockObserver = nil
        }
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = Texts.title(kind: prompt.kind ?? "", asker: prompt.asker ?? "")
        alert.informativeText = Texts.subtitle
        let allow = alert.addButton(withTitle: Texts.allow)
        allow.target = self
        allow.action = #selector(allowClicked)
        let refuse = alert.addButton(withTitle: Texts.refuse)
        refuse.keyEquivalent = "\u{1b}"
        refuse.target = self
        refuse.action = #selector(refuseClicked)
        alert.accessoryView = accessoryView()
        alert.layout()
        let window = alert.window
        window.level = .modalPanel
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        window.center()
        self.alert = alert
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        link.send(HelperMessage(type: "shown", id: prompt.id))
        let answerBy = Date().addingTimeInterval(prompt.answerSeconds ?? 240)
        schedule(at: min(answerBy, expiresAt), answer: "timeout")
    }

    private func setButtonsEnabled(_ enabled: Bool) {
        alert?.buttons.forEach { $0.isEnabled = enabled }
    }

    @objc private func refuseClicked() {
        finish("refused")
    }

    @objc private func allowClicked() {
        guard !finished, context == nil else {
            return
        }
        setButtonsEnabled(false)
        let context = LAContext()
        self.context = context
        let challenge = prompt.challenge ?? ""
        let blob = prompt.keyBlob ?? ""
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: Texts.unlockReason(minutes: minutes, selfEmail: prompt.asker == "self" ? (prompt.selfEmail ?? "") : nil)) { success, _ in
            let result = ApprovalKey.approve(unlocked: success, challenge: challenge, blob: blob, context: context)
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.finished else {
                    return
                }
                self.context = nil
                switch result {
                case .approved(let signature):
                    self.finish("approved", signature: signature)
                case .keyUnusable(let problem):
                    self.finish("key-unusable", problem: problem)
                case .retry:
                    self.setButtonsEnabled(true)
                    self.alert?.window.makeKeyAndOrderFront(nil)
                }
            }
        }
    }

    private func finish(_ answer: String, signature: String? = nil, problem: String? = nil) {
        guard !finished else {
            return
        }
        finished = true
        tearDown()
        link.send(HelperMessage(type: "answer", id: prompt.id, decision: answer, signature: signature, problem: problem))
        onFinish?()
    }

    private func tearDown() {
        timer?.invalidate()
        timer = nil
        context?.invalidate()
        context = nil
        if let observer = unlockObserver {
            DistributedNotificationCenter.default().removeObserver(observer)
            unlockObserver = nil
        }
        alert?.window.orderOut(nil)
        alert = nil
    }
}
