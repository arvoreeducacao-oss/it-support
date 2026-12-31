using System.Threading.Tasks;
using System.Windows;
using System.Windows.Interop;

namespace Guard.Helper;

public partial class EnrollWindow : Window
{
    public EnrollWindow()
    {
        InitializeComponent();
        Title = Texts.AppName;
        Heading.Text = Texts.EnrollTitle;
        Body.Text = Texts.EnrollBody;
    }

    public async Task<int> RunAsync()
    {
        Left = (SystemParameters.WorkArea.Width - Width) / 2;
        Top = SystemParameters.WorkArea.Top + 24;
        Show();
        Activate();
        Native.SetForegroundWindow(new WindowInteropHelper(this).Handle);
        Native.AllowSetForegroundWindow(Native.ASFW_ANY);
        var code = await ApprovalKey.EnrollAsync();
        Close();
        return code;
    }
}
