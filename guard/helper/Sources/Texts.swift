enum Texts {
    static func title(kind: String, asker: String) -> String {
        if asker == "self" {
            return "Você pediu ajuda ao suporte de TI no Slack"
        }
        switch kind {
        case "screen":
            return "O suporte de TI quer ver a sua tela"
        case "ai":
            return "O suporte de TI quer deixar a IA do suporte ajudar neste Mac"
        default:
            return "O suporte de TI quer acessar este Mac"
        }
    }

    static let subtitle = "Ninguém entra neste Mac sem o seu ok."
    static let verified = "✓\u{00A0}conferido"

    static func reason(_ text: String) -> String {
        "Motivo: \"\(text)\""
    }

    static func selfRequest(_ text: String) -> String {
        "\"\(text)\""
    }

    static func selfAccount(_ email: String) -> String {
        email.isEmpty ? "Conta de Slack não informada" : "Pedido pela conta de Slack \(email)"
    }

    static let selfExplanation = "A IA do suporte vai usar este Mac para resolver."

    static func footer(minutes: Int) -> String {
        "O acesso dura \(minutes) minutos. Durante esse tempo, o suporte de TI tem acesso completo a este Mac: tela, terminal e arquivos. Você pode encerrar antes pelo ícone na barra de menus."
    }

    static let allow = "Permitir"
    static let refuse = "Recusar"

    static func unlockReason(minutes: Int, selfEmail: String?) -> String {
        let reason = "permitir o acesso do suporte por \(minutes) minutos"
        guard let email = selfEmail else {
            return reason
        }
        return "\(reason). \(selfAccount(email))"
    }

    static let menuHeader = "Suporte de TI com acesso"

    static func nameFromPanel(_ name: String) -> String {
        "\(name) · nome informado pelo painel"
    }

    static func menuDetail(email: String, kind: String, asker: String, until: String) -> String {
        let who = asker == "self" ? "Pedido seu no Slack" : email
        return "\(who) · \(activity(kind: kind)) · até \(until)"
    }

    static func activity(kind: String) -> String {
        switch kind {
        case "screen":
            return "ver a tela"
        case "ai":
            return "IA do suporte"
        default:
            return "acessar o Mac"
        }
    }

    static let endNow = "Encerrar agora"
}
