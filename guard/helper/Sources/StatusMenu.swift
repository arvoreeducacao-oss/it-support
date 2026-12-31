import AppKit

final class StatusMenu: NSObject {
    private var item: NSStatusItem?
    private var timer: Timer?
    private let onEnd: () -> Void
    private let clock: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter
    }()

    init(onEnd: @escaping () -> Void) {
        self.onEnd = onEnd
    }

    func show(_ state: DaemonMessage) {
        let until = Date(timeIntervalSince1970: state.until ?? 0)
        guard until > Date() else {
            hide()
            return
        }
        let time = clock.string(from: until)
        let item = self.item ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        self.item = item
        if let button = item.button {
            let symbol = NSImage(systemSymbolName: "lock.open.display", accessibilityDescription: Texts.menuHeader)
                ?? NSImage(systemSymbolName: "display", accessibilityDescription: Texts.menuHeader)
            symbol?.isTemplate = true
            button.image = symbol
            button.imagePosition = .imageLeading
            button.title = time
            button.toolTip = Texts.menuHeader
        }
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.addItem(header())
        let detail = NSMenuItem(title: Texts.menuDetail(email: state.operatorEmail ?? "", kind: state.kind ?? "", asker: state.asker ?? "", until: time), action: nil, keyEquivalent: "")
        detail.isEnabled = false
        menu.addItem(detail)
        menu.addItem(.separator())
        let end = NSMenuItem(title: Texts.endNow, action: #selector(endNow), keyEquivalent: "")
        end.target = self
        menu.addItem(end)
        item.menu = menu
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: until.timeIntervalSinceNow, repeats: false) { [weak self] _ in
            self?.hide()
        }
    }

    private func header() -> NSMenuItem {
        if #available(macOS 14.0, *) {
            return NSMenuItem.sectionHeader(title: Texts.menuHeader)
        }
        let item = NSMenuItem(title: Texts.menuHeader, action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }

    func hide() {
        timer?.invalidate()
        timer = nil
        if let item {
            NSStatusBar.system.removeStatusItem(item)
        }
        item = nil
    }

    @objc private func endNow() {
        onEnd()
    }
}
