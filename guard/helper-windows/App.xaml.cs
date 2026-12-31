using System;
using System.Collections.Generic;
using System.Windows;

namespace Guard.Helper;

public partial class App : Application
{
    private static readonly string DefaultPipe = @"\\.\pipe\" + Brand.PipeName;
    private readonly Dictionary<string, PromptWindow> prompts = new();
    private DaemonLink? link;
    private AccessIndicator? indicator;

    private static string PipeFrom(string[] arguments)
    {
        for (var index = 0; index + 1 < arguments.Length; index++)
        {
            if (arguments[index] == "--pipe")
            {
                return arguments[index + 1];
            }
        }
        return DefaultPipe;
    }

    private async void OnStartup(object sender, StartupEventArgs e)
    {
        if (e.Args.Length > 0 && e.Args[0] == ApprovalKey.EnrollArgument)
        {
            var available = await ApprovalKey.CheckAvailableAsync();
            Shutdown(available != 0 ? available : await new EnrollWindow().RunAsync());
            return;
        }
        var daemon = new DaemonLink(PipeFrom(e.Args));
        link = daemon;
        indicator = new AccessIndicator(() => daemon.Send(new HelperMessage("end")));
        daemon.Message += message => Dispatcher.InvokeAsync(() => Handle(message));
        daemon.Disconnected += () => Dispatcher.InvokeAsync(OnDisconnected);
        daemon.Start();
    }

    private void Handle(DaemonMessage message)
    {
        switch (message.Type)
        {
            case "prompt":
                if (message.Id == null || prompts.ContainsKey(message.Id) || link == null)
                {
                    return;
                }
                var id = message.Id;
                var window = new PromptWindow(message, link);
                prompts[id] = window;
                window.Finished += () => prompts.Remove(id);
                window.Start();
                break;
            case "dismiss":
                if (message.Id != null && prompts.TryGetValue(message.Id, out var shown))
                {
                    shown.Dismiss();
                }
                break;
            case "state":
                if (message.Open == true)
                {
                    indicator?.Show(message);
                }
                else
                {
                    indicator?.Hide();
                }
                break;
        }
    }

    private void OnDisconnected()
    {
        foreach (var window in new List<PromptWindow>(prompts.Values))
        {
            window.Dismiss();
        }
        prompts.Clear();
        indicator?.Hide();
    }
}
