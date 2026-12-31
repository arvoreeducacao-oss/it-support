package texts

import (
	"fmt"
	"strings"

	"github.com/arvoreeducacao-oss/it-support/guard/internal/brand"
	"github.com/arvoreeducacao-oss/it-support/guard/internal/request"
)

var AppName = brand.Product

const (
	Subtitle     = "Ninguém entra neste computador sem o seu ok."
	Verified     = "✓ conferido"
	Allow        = "Permitir"
	Refuse       = "Recusar"
	EndNow       = "Encerrar agora"
	MenuHeader   = "Suporte de TI com acesso"
	SelfWho      = "Pedido seu no Slack"
	GivenByPanel = "nome informado pelo painel"
	SelfExplain  = "A IA do suporte vai usar este computador para resolver."
	WaylandTitle = "A tela não vai aparecer para o suporte"
	WaylandBody  = "Este computador está usando Wayland, e o suporte só vê a tela em X11. Para mostrar a tela, saia da sua conta e, na tela de entrada, escolha a sessão com Xorg ou X11."
	WaylandOnly  = "Este computador está usando Wayland e não tem sessão X11 instalada, e o suporte só vê a tela em X11. O suporte pode ajudar por outros caminhos."
	WaylandMenu  = "O suporte não vê a tela em Wayland"
	Confirm      = "Confirmar"
	Cancel       = "Cancelar"
	PasswordOf   = "Senha"
	KeysAsk      = "Aperte P para permitir ou R para recusar."
	KeysEnd      = "Aperte Enter para encerrar o acesso."
	KeysClose    = "Aperte Enter para fechar."
	WrongSecret  = "A senha não confere. Tente de novo."
	NoUnlock     = "Este computador não conseguiu pedir a sua confirmação, então o acesso não foi aprovado. Fale com o suporte de TI por outro canal."
)

func Title(kind, asker string) string {
	if asker == "self" {
		return "Você pediu ajuda ao suporte de TI no Slack"
	}
	switch kind {
	case "screen":
		return "O suporte de TI quer ver a sua tela"
	case "ai":
		return "O suporte de TI quer deixar a IA do suporte ajudar neste computador"
	default:
		return "O suporte de TI quer acessar este computador"
	}
}

func Reason(text string) string {
	return fmt.Sprintf("Motivo: \"%s\"", text)
}

func SelfRequest(text string) string {
	return fmt.Sprintf("\"%s\"", text)
}

func SelfAccount(email string) string {
	if email == "" {
		return "Conta de Slack não informada"
	}
	return "Pedido pela conta de Slack " + email
}

func Footer(minutes int64) string {
	return fmt.Sprintf("O acesso dura %d minutos. Durante esse tempo, o suporte de TI tem acesso completo a este computador: tela, terminal e arquivos. Depois de Permitir, o computador pede a sua senha ou digital. Você pode encerrar antes em Encerrar agora, no ícone perto do relógio ou na janela do suporte.", minutes)
}

func PanelName(name string) string {
	return name + " · " + GivenByPanel
}

func Activity(kind string) string {
	switch kind {
	case "screen":
		return "ver a tela"
	case "ai":
		return "IA do suporte"
	default:
		return "acessar o computador"
	}
}

func MenuDetail(email, kind, asker, until string) string {
	who := email
	if asker == "self" {
		who = SelfWho
	}
	return fmt.Sprintf("%s · %s · até %s", who, Activity(kind), until)
}

func TrayTip(until string) string {
	return MenuHeader + " até " + until
}

func WaylandBlocksScreen(kind, display string) bool {
	return kind == "screen" && display == "wayland"
}

func plainEmail(email string) string {
	return strings.Map(func(r rune) rune {
		if r < 128 && (r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("@._%+-", r)) {
			return r
		}
		return -1
	}, email)
}

func UnlockMessage(prompt request.Prompt, minutes int64) string {
	if prompt.Asker == "self" {
		return fmt.Sprintf("Confirme para a IA do suporte usar este computador por %d minutos, como você pediu no Slack. %s.", minutes, SelfAccount(plainEmail(prompt.SelfEmail)))
	}
	wish := "acessar este computador"
	switch prompt.Kind {
	case "screen":
		wish = "ver a sua tela"
	case "ai":
		wish = "deixar a IA do suporte ajudar neste computador"
	}
	return fmt.Sprintf("Confirme para permitir que %s, do suporte de TI, possa %s por %d minutos.", plainEmail(prompt.OperatorEmail), wish, minutes)
}
