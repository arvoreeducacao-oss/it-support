import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum ApprovalKeyError: Error {
    case unavailable
    case accessControl
    case badBlob
}

enum ApprovalResult: Equatable {
    case approved(String)
    case keyUnusable(String)
    case retry
}

enum ApprovalKey {
    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func data(base64URL text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while base64.count % 4 != 0 {
            base64 += "="
        }
        return Data(base64Encoded: base64)
    }

    static func create() throws -> [String: String] {
        guard SecureEnclave.isAvailable else {
            throw ApprovalKeyError.unavailable
        }
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error) else {
            throw ApprovalKeyError.accessControl
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        return ["publicKey": base64URL(key.publicKey.x963Representation), "blob": base64URL(key.dataRepresentation)]
    }

    static func enroll() -> Int32 {
        do {
            let output = try JSONSerialization.data(withJSONObject: try create())
            FileHandle.standardOutput.write(output)
            return 0
        } catch ApprovalKeyError.unavailable {
            FileHandle.standardError.write(Data("no Secure Enclave\n".utf8))
            return 4
        } catch {
            FileHandle.standardError.write(Data("\(error)\n".utf8))
            return 3
        }
    }

    static func sign(challenge: String, blob: String, context: LAContext) throws -> String {
        guard let data = data(base64URL: blob) else {
            throw ApprovalKeyError.badBlob
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data, authenticationContext: context)
        return base64URL(try key.signature(for: Data(challenge.utf8)).derRepresentation)
    }

    static func approve(unlocked: Bool, challenge: String, blob: String, context: LAContext) -> ApprovalResult {
        guard unlocked else {
            return .retry
        }
        do {
            return .approved(try sign(challenge: challenge, blob: blob, context: context))
        } catch let error as NSError where error.domain == LAErrorDomain {
            return .retry
        } catch {
            return .keyUnusable(String(String(describing: error).prefix(200)))
        }
    }
}
