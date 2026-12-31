using System;
using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Interop;
using System.Windows.Threading;
using Microsoft.Win32;

namespace Guard.Helper;

public partial class PromptWindow : Window
{
    private readonly DaemonMessage prompt;
    private readonly DaemonLink link;
    private readonly DispatcherTimer timer = new();
    private string timerAnswer = "timeout";
    private bool waitingForUnlock;
    private bool verifying;
    private ApprovalKey? signer;
    private bool finished;

    public event Action? Finished;

    public PromptWindow(DaemonMessage prompt, DaemonLink link)
    {
        this.prompt = prompt;
        this.link = link;
        InitializeComponent();
        Title = Texts.AppName;
        Heading.Text = Texts.Title(prompt.Kind ?? "", prompt.Asker ?? "");
        Subtitle.Text = Texts.Subtitle;
        Footer.Text = Texts.Footer(Minutes);
        AllowButton.Content = Texts.Allow;
        RefuseButton.Content = Texts.Refuse;
        FillDetails();
        if (NeedsWindowsHello)
        {
            SetupNote.Text = Texts.HelloSetup;
            SetupNote.Visibility = Visibility.Visible;
            Footer.Visibility = Visibility.Collapsed;
            AllowButton.Visibility = Visibility.Collapsed;
            RefuseButton.Content = Texts.Close;
            RefuseButton.IsDefault = true;
        }
        timer.Tick += (_, _) => Finish(timerAnswer);
    }

    private int Minutes => prompt.Minutes ?? 30;

    private bool NeedsWindowsHello => prompt.Setup == "windows-hello";

    private DateTimeOffset ExpiresAt => DateTimeOffset.FromUnixTimeMilliseconds((long)((prompt.ExpiresAt ?? 0) * 1000));

    private static TextBlock Line(string text) => new() { Text = text, TextWrapping = TextWrapping.Wrap };

    private void FillDetails()
    {
        if (prompt.Asker == "self")
        {
            var account = Line(Texts.SelfAccount(prompt.SelfEmail ?? ""));
            account.FontWeight = FontWeights.SemiBold;
            Details.Children.Add(account);
            Details.Children.Add(Line(Texts.SelfRequest(prompt.SelfText ?? "")));
            var explanation = Line(Texts.SelfExplanation);
            explanation.SetResourceReference(TextBlock.ForegroundProperty, "TextFillColorSecondaryBrush");
            Details.Children.Add(explanation);
            return;
        }
        var identity = Line("");
        identity.Inlines.Add(new Run((prompt.OperatorEmail ?? "") + " ") { FontWeight = FontWeights.SemiBold });
        var verified = new Run(Texts.Verified) { FontWeight = FontWeights.SemiBold };
        verified.SetResourceReference(TextElement.ForegroundProperty, "SystemFillColorSuccessBrush");
        identity.Inlines.Add(verified);
        Details.Children.Add(identity);
        if (!string.IsNullOrEmpty(prompt.OperatorName))
        {
            var name = Line(Texts.PanelName(prompt.OperatorName));
            name.SetResourceReference(TextBlock.ForegroundProperty, "TextFillColorSecondaryBrush");
            Details.Children.Add(name);
        }
        if (!string.IsNullOrEmpty(prompt.Reason))
        {
            Details.Children.Add(Line(Texts.Reason(prompt.Reason)));
        }
    }

    public void Start()
    {
        if (ExpiresAt <= DateTimeOffset.Now)
        {
            Finish("unseen");
            return;
        }
        if (SessionLock.IsLocked())
        {
            waitingForUnlock = true;
            SystemEvents.SessionSwitch += OnSessionSwitch;
            Schedule(ExpiresAt, "unseen");
            return;
        }
        Present();
    }

    private void OnSessionSwitch(object sender, SessionSwitchEventArgs e)
    {
        if (e.Reason == SessionSwitchReason.SessionUnlock)
        {
            Dispatcher.InvokeAsync(Present);
        }
    }

    private void StopWaitingForUnlock()
    {
        if (waitingForUnlock)
        {
            waitingForUnlock = false;
            SystemEvents.SessionSwitch -= OnSessionSwitch;
        }
    }

    private void Schedule(DateTimeOffset at, string answer)
    {
        timer.Stop();
        timerAnswer = answer;
        var wait = at - DateTimeOffset.Now;
        timer.Interval = wait > TimeSpan.Zero ? wait : TimeSpan.FromMilliseconds(1);
        timer.Start();
    }

    private void Present()
    {
        if (finished || IsVisible)
        {
            return;
        }
        StopWaitingForUnlock();
        Show();
        Activate();
        Native.SetForegroundWindow(new WindowInteropHelper(this).Handle);
        (NeedsWindowsHello ? RefuseButton : AllowButton).Focus();
        link.Send(new HelperMessage("shown", prompt.Id));
        var answerBy = DateTimeOffset.Now.AddSeconds(prompt.AnswerSeconds ?? 240);
        Schedule(answerBy < ExpiresAt ? answerBy : ExpiresAt, "timeout");
    }

    private void SetButtonsEnabled(bool enabled)
    {
        AllowButton.IsEnabled = enabled;
        RefuseButton.IsEnabled = enabled;
    }

    private void OnRefuse(object sender, RoutedEventArgs e)
    {
        Finish("refused");
    }

    private async void OnAllow(object sender, RoutedEventArgs e)
    {
        if (finished || verifying || NeedsWindowsHello)
        {
            return;
        }
        verifying = true;
        SetButtonsEnabled(false);
        var centered = Top;
        Topmost = false;
        Top = SystemParameters.WorkArea.Top + 24;
        Native.AllowSetForegroundWindow(Native.ASFW_ANY);
        var outcome = new SignOutcome(SignStatus.Cancelled);
        signer = new ApprovalKey();
        try
        {
            outcome = await signer.SignAsync(prompt.Challenge ?? "");
        }
        catch (Exception problem)
        {
            outcome = new SignOutcome(SignStatus.Unusable, Problem: problem.Message);
        }
        signer = null;
        verifying = false;
        if (finished)
        {
            return;
        }
        if (outcome.Status == SignStatus.Signed)
        {
            Finish("approved", outcome.Signature);
            return;
        }
        if (outcome.Status == SignStatus.Unusable)
        {
            Finish("key-unusable", problem: outcome.Problem);
            return;
        }
        Top = centered;
        Topmost = true;
        SetButtonsEnabled(true);
        Activate();
        AllowButton.Focus();
    }

    private void OnClosing(object? sender, CancelEventArgs e)
    {
        if (finished)
        {
            return;
        }
        if (verifying)
        {
            e.Cancel = true;
            return;
        }
        e.Cancel = true;
        Finish("refused");
    }

    public void Dismiss()
    {
        if (finished)
        {
            return;
        }
        finished = true;
        TearDown();
        Finished?.Invoke();
    }

    private void Finish(string answer, string? signature = null, string? problem = null)
    {
        if (finished)
        {
            return;
        }
        finished = true;
        TearDown();
        link.Send(new HelperMessage("answer", prompt.Id, answer, signature, problem));
        Finished?.Invoke();
    }

    private void TearDown()
    {
        signer?.Cancel();
        timer.Stop();
        StopWaitingForUnlock();
        Close();
    }
}
