namespace Guard.Helper;

public static class Texts
{
    public static string AppName => Brand.Product;
    public const string Subtitle = "Ninguém entra neste computador sem o seu ok.";
    public const string Verified = "✓ conferido";
    public const string SelfExplanation = "A IA do suporte vai usar este computador para resolver.";
    public const string Allow = "Permitir";
    public const string Refuse = "Recusar";
    public const string Close = "Fechar";
    public const string HelloSetup = "Para aprovar, crie antes um PIN do Windows em Configurações > Contas > Opções de entrada > PIN.";
    public const string MenuHeader = "Suporte de TI com acesso";
    public const string EndNow = "Encerrar agora";
    public const string SelfWho = "Pedido seu no Slack";
    public const string GivenByPanel = "nome informado pelo painel";
    public const string EnrollTitle = "Primeiro, a sua chave de aprovação";
    public const string EnrollBody = "O suporte de TI pediu acesso a este computador. Antes, o Windows Hello vai confirmar que é você para criar a chave que assina as suas aprovações. Isso acontece uma vez só.";

    public static string Title(string kind, string asker)
    {
        if (asker == "self")
        {
            return "Você pediu ajuda ao suporte de TI no Slack";
        }
        return kind switch
        {
            "screen" => "O suporte de TI quer ver a sua tela",
            "ai" => "O suporte de TI quer deixar a IA do suporte ajudar neste computador",
            _ => "O suporte de TI quer acessar este computador",
        };
    }

    public static string Reason(string text) => $"Motivo: \"{text}\"";

    public static string SelfRequest(string text) => $"\"{text}\"";

    public static string SelfAccount(string email) => email == "" ? "Conta de Slack não informada" : $"Pedido pela conta de Slack {email}";

    public static string Footer(int minutes) => $"O acesso dura {minutes} minutos. Durante esse tempo, o suporte de TI tem acesso completo a este computador: tela, terminal e arquivos. Você pode encerrar antes pelo ícone perto do relógio.";

    public static string PanelName(string name) => $"{name} · {GivenByPanel}";

    public static string Activity(string kind) => kind switch
    {
        "screen" => "ver a tela",
        "ai" => "IA do suporte",
        _ => "acessar o computador",
    };

    public static string MenuDetail(string email, string kind, string asker, string until)
    {
        var who = asker == "self" ? SelfWho : email;
        return $"{who} · {Activity(kind)} · até {until}";
    }

    public static string TrayTip(string until) => $"{MenuHeader} até {until}";
}
