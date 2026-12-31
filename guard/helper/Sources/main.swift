import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    private let link: DaemonLink
    private var prompts: [String: PromptController] = [:]
    private lazy var statusMenu = StatusMenu { [weak self] in
        self?.link.send(HelperMessage(type: "end"))
    }

    init(socketPath: String) {
        link = DaemonLink(path: socketPath)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        link.onMessage = { [weak self] message in self?.handle(message) }
        link.onDisconnect = { [weak self] in self?.disconnected() }
        link.start()
    }

    private func handle(_ message: DaemonMessage) {
        switch message.type {
        case "prompt":
            guard let id = message.id, prompts[id] == nil else {
                return
            }
            let controller = PromptController(prompt: message, link: link)
            prompts[id] = controller
            controller.onFinish = { [weak self] in self?.prompts[id] = nil }
            controller.start()
        case "dismiss":
            if let id = message.id {
                prompts[id]?.dismiss()
            }
        case "state":
            if message.open == true {
                statusMenu.show(message)
            } else {
                statusMenu.hide()
            }
        default:
            break
        }
    }

    private func disconnected() {
        for controller in prompts.values {
            controller.dismiss()
        }
        prompts.removeAll()
    }
}

let arguments = CommandLine.arguments
if arguments.count == 2 && arguments[1] == "--enroll" {
    exit(ApprovalKey.enroll())
}
let bundledSocket = Bundle.main.object(forInfoDictionaryKey: "GuardSocket") as? String
let socketPath = arguments.count == 3 && arguments[1] == "--socket" ? arguments[2] : bundledSocket ?? "/var/run/it-support-guard/helper.sock"
let delegate = AppDelegate(socketPath: socketPath)
let application = NSApplication.shared
application.setActivationPolicy(.accessory)
application.delegate = delegate
application.run()
