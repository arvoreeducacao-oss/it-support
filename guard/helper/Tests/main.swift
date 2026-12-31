import CryptoKit
import Foundation
import LocalAuthentication

var failures = 0

func expect(_ condition: Bool, _ what: String) {
    if !condition {
        failures += 1
        FileHandle.standardError.write(Data("FAIL: \(what)\n".utf8))
    }
}

expect(Texts.menuDetail(email: "teodoro@example.com", kind: "screen", asker: "operator", until: "15:32") == "teodoro@example.com · ver a tela · até 15:32", "the menu bar names the verified email")
expect(!Texts.title(kind: "device", asker: "operator").contains("verificação"), "the window does not promise only a check")
expect(Texts.footer(minutes: 30).contains("acesso completo a este Mac: tela, terminal e arquivos"), "the footer says what the access covers")
expect(Texts.selfAccount("rosa@example.com") == "Pedido pela conta de Slack rosa@example.com", "a Slack request names the account that asked")
expect(Texts.selfAccount("") == "Conta de Slack não informada", "a Slack request without an account says so")
expect(Texts.unlockReason(minutes: 30, selfEmail: nil) == "permitir o acesso do suporte por 30 minutos", "an operator request keeps its unlock reason")
expect(Texts.unlockReason(minutes: 30, selfEmail: "rosa@example.com") == "permitir o acesso do suporte por 30 minutos. Pedido pela conta de Slack rosa@example.com", "the unlock reason names the Slack account")
expect(Texts.menuDetail(email: "", kind: "ai", asker: "self", until: "15:32") == "Pedido seu no Slack · IA do suporte · até 15:32", "a Slack request names the person's own request")
expect(Texts.nameFromPanel("Teodoro Vasconcelos") == "Teodoro Vasconcelos · nome informado pelo painel", "the panel's name carries its label")

let sample = Data([0xfb, 0xff, 0x00, 0x10, 0x3e])
expect(ApprovalKey.data(base64URL: ApprovalKey.base64URL(sample)) == sample, "base64url round trip")
expect(!ApprovalKey.base64URL(sample).contains("="), "base64url has no padding")

if case .keyUnusable(let problem) = ApprovalKey.approve(unlocked: true, challenge: "x", blob: "AAAA", context: LAContext()) {
    expect(!problem.isEmpty, "the unusable key says why")
} else {
    expect(false, "a blob that is not a Secure Enclave key is reported as unusable")
}
expect(ApprovalKey.approve(unlocked: false, challenge: "x", blob: "AAAA", context: LAContext()) == .retry, "a failed unlock leaves the window open")

if SecureEnclave.isAvailable {
    do {
        let created = try ApprovalKey.create()
        expect(ApprovalKey.data(base64URL: created["publicKey"] ?? "")?.count == 65, "the public key is an uncompressed P-256 point")
        expect((ApprovalKey.data(base64URL: created["blob"] ?? "")?.count ?? 0) > 0, "the Secure Enclave blob is there")
        let context = LAContext()
        context.interactionNotAllowed = true
        do {
            _ = try ApprovalKey.sign(challenge: "it-support-guard-approval-v1\nreq\n\n0\nx", blob: created["blob"] ?? "", context: context)
            expect(false, "the key signed without the person")
        } catch {
            expect(true, "the key needs the person")
        }
    } catch {
        expect(false, "creating the key failed: \(error)")
    }
} else {
    print("no Secure Enclave on this computer: key checks skipped")
}

if failures > 0 {
    exit(1)
}
print("helper tests passed")
