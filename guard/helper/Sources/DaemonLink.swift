import Foundation

struct DaemonMessage: Decodable {
    let type: String
    let id: String?
    let kind: String?
    let asker: String?
    let operatorEmail: String?
    let operatorName: String?
    let reason: String?
    let selfText: String?
    let selfEmail: String?
    let expiresAt: Double?
    let minutes: Int?
    let answerSeconds: Double?
    let open: Bool?
    let until: Double?
    let challenge: String?
    let keyBlob: String?
}

struct HelperMessage: Encodable {
    let type: String
    var id: String? = nil
    var decision: String? = nil
    var signature: String? = nil
    var problem: String? = nil
}

final class DaemonLink {
    private let path: String
    private let writer = DispatchQueue(label: (Bundle.main.bundleIdentifier ?? "guard-helper") + ".writer")
    private var socket: Int32 = -1
    var onMessage: ((DaemonMessage) -> Void)?
    var onDisconnect: (() -> Void)?

    init(path: String) {
        self.path = path
    }

    func start() {
        Thread.detachNewThread { [self] in
            while true {
                let connected = connect()
                if connected >= 0 {
                    writer.sync { socket = connected }
                    readLines(from: connected)
                    writer.sync { socket = -1 }
                    close(connected)
                    DispatchQueue.main.async { self.onDisconnect?() }
                }
                sleep(2)
            }
        }
    }

    func send(_ message: HelperMessage) {
        guard var data = try? JSONEncoder().encode(message) else {
            return
        }
        data.append(0x0A)
        writer.async { [self] in
            guard socket >= 0 else {
                return
            }
            _ = data.withUnsafeBytes { write(socket, $0.baseAddress, data.count) }
        }
    }

    private func connect() -> Int32 {
        let descriptor = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else {
            return -1
        }
        var noSignal: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size))
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else {
            close(descriptor)
            return -1
        }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard result == 0 else {
            close(descriptor)
            return -1
        }
        return descriptor
    }

    private func readLines(from descriptor: Int32) {
        var pending = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = read(descriptor, &buffer, buffer.count)
            guard count > 0 else {
                return
            }
            pending.append(buffer, count: count)
            while let newline = pending.firstIndex(of: 0x0A) {
                let line = pending.subdata(in: pending.startIndex..<newline)
                pending.removeSubrange(pending.startIndex...newline)
                if let message = try? JSONDecoder().decode(DaemonMessage.self, from: line) {
                    DispatchQueue.main.async { self.onMessage?(message) }
                }
            }
            if pending.count > 65536 {
                return
            }
        }
    }
}
