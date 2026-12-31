using System;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;

namespace Guard.Helper;

public partial class AccessFlyout : Window
{
    private const double Gap = 12;
    private readonly Action onEnd;

    public AccessFlyout(Action onEnd)
    {
        this.onEnd = onEnd;
        InitializeComponent();
        Title = Texts.MenuHeader;
        Header.Text = Texts.MenuHeader;
        EndButton.Content = Texts.EndNow;
        SourceInitialized += (_, _) =>
        {
            var round = Native.DWMWCP_ROUND;
            Native.DwmSetWindowAttribute(new WindowInteropHelper(this).Handle, Native.DWMWA_WINDOW_CORNER_PREFERENCE, ref round, Marshal.SizeOf<int>());
        };
    }

    public void Open(string detail)
    {
        Detail.Text = detail;
        Show();
        UpdateLayout();
        var area = SystemParameters.WorkArea;
        Left = area.Right - ActualWidth - Gap;
        Top = area.Bottom - ActualHeight - Gap;
        Activate();
        Native.SetForegroundWindow(new WindowInteropHelper(this).Handle);
    }

    private void OnDeactivated(object? sender, EventArgs e)
    {
        Hide();
    }

    private void OnEnd(object sender, RoutedEventArgs e)
    {
        Hide();
        onEnd();
    }
}
