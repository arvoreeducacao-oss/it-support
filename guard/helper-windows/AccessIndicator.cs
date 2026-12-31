using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Interop;
using System.Windows.Threading;
using Microsoft.Win32;

namespace Guard.Helper;

public sealed class AccessIndicator
{
    private const int IconId = 1;
    private const int CallbackMessage = Native.WM_APP + 1;
    private readonly Action onEnd;
    private readonly HwndSource window;
    private readonly int taskbarCreated;
    private readonly DispatcherTimer timer = new();
    private readonly DispatcherTimer promote = new() { Interval = TimeSpan.FromSeconds(1) };
    private AccessFlyout? flyout;
    private IntPtr icon;
    private bool visible;
    private string detail = "";
    private string tip = "";

    public AccessIndicator(Action onEnd)
    {
        this.onEnd = onEnd;
        taskbarCreated = Native.RegisterWindowMessage("TaskbarCreated");
        window = new HwndSource(new HwndSourceParameters(Brand.IndicatorName) { Width = 0, Height = 0, WindowStyle = unchecked((int)0x80000000) });
        window.AddHook(OnMessage);
        Native.ChangeWindowMessageFilterEx(window.Handle, CallbackMessage, Native.MSGFLT_ALLOW, IntPtr.Zero);
        Native.ChangeWindowMessageFilterEx(window.Handle, taskbarCreated, Native.MSGFLT_ALLOW, IntPtr.Zero);
        timer.Tick += (_, _) => Hide();
        promote.Tick += (_, _) =>
        {
            promote.Stop();
            KeepVisible();
        };
    }

    private IntPtr Icon()
    {
        if (icon != IntPtr.Zero)
        {
            return icon;
        }
        var path = Path.Combine(AppContext.BaseDirectory, "app.ico");
        var dpi = Native.GetDpiForSystem();
        icon = Native.LoadImage(IntPtr.Zero, path, Native.IMAGE_ICON, Native.GetSystemMetricsForDpi(Native.SM_CXSMICON, dpi), Native.GetSystemMetricsForDpi(Native.SM_CYSMICON, dpi), Native.LR_LOADFROMFILE);
        return icon;
    }

    private Native.NOTIFYICONDATA Data(int flags)
    {
        return new Native.NOTIFYICONDATA
        {
            cbSize = Marshal.SizeOf<Native.NOTIFYICONDATA>(),
            hWnd = window.Handle,
            uID = IconId,
            uFlags = flags,
            uCallbackMessage = CallbackMessage,
            hIcon = Icon(),
            szTip = tip,
            szInfo = "",
            szInfoTitle = "",
        };
    }

    private void Add()
    {
        var data = Data(Native.NIF_MESSAGE | Native.NIF_ICON | Native.NIF_TIP | Native.NIF_SHOWTIP);
        Native.Shell_NotifyIcon(Native.NIM_ADD, ref data);
        data.uVersion = Native.NOTIFYICON_VERSION_4;
        Native.Shell_NotifyIcon(Native.NIM_SETVERSION, ref data);
    }

    private static void KeepVisible()
    {
        var executable = Environment.ProcessPath;
        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (executable == null || !executable.StartsWith(programFiles, StringComparison.OrdinalIgnoreCase))
        {
            return;
        }
        var relative = executable[programFiles.Length..];
        try
        {
            using var settings = Registry.CurrentUser.OpenSubKey(@"Control Panel\NotifyIconSettings");
            if (settings == null)
            {
                return;
            }
            foreach (var name in settings.GetSubKeyNames())
            {
                using var entry = settings.OpenSubKey(name, true);
                if (entry?.GetValue("ExecutablePath") is string path && path.EndsWith(relative, StringComparison.OrdinalIgnoreCase) && entry.GetValue("IsPromoted") == null)
                {
                    entry.SetValue("IsPromoted", 1, RegistryValueKind.DWord);
                }
            }
        }
        catch (Exception)
        {
        }
    }

    public void Show(DaemonMessage state)
    {
        var until = DateTimeOffset.FromUnixTimeMilliseconds((long)((state.Until ?? 0) * 1000)).ToLocalTime();
        var remaining = until - DateTimeOffset.Now;
        if (remaining <= TimeSpan.Zero)
        {
            Hide();
            return;
        }
        var time = until.ToString("HH:mm");
        detail = Texts.MenuDetail(state.OperatorEmail ?? "", state.Kind ?? "", state.Asker ?? "", time);
        tip = Texts.TrayTip(time);
        if (visible)
        {
            var data = Data(Native.NIF_TIP | Native.NIF_SHOWTIP);
            Native.Shell_NotifyIcon(Native.NIM_MODIFY, ref data);
        }
        else
        {
            Add();
            visible = true;
            promote.Stop();
            promote.Start();
        }
        timer.Stop();
        timer.Interval = remaining;
        timer.Start();
    }

    public void Hide()
    {
        timer.Stop();
        flyout?.Hide();
        if (!visible)
        {
            return;
        }
        var data = Data(0);
        Native.Shell_NotifyIcon(Native.NIM_DELETE, ref data);
        visible = false;
    }

    private void OpenFlyout()
    {
        flyout ??= new AccessFlyout(onEnd);
        flyout.Open(detail);
    }

    private IntPtr OnMessage(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (message == taskbarCreated && visible)
        {
            Add();
            return IntPtr.Zero;
        }
        if (message != CallbackMessage)
        {
            return IntPtr.Zero;
        }
        var notification = (int)(lParam.ToInt64() & 0xFFFF);
        if (notification == Native.NIN_SELECT || notification == Native.NIN_KEYSELECT || notification == Native.WM_CONTEXTMENU)
        {
            OpenFlyout();
            handled = true;
        }
        return IntPtr.Zero;
    }
}
