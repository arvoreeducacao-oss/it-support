using System.Runtime.CompilerServices;

namespace Guard.Helper;

internal static class LoadPolicy
{
    private const int ProcessSignaturePolicy = 8;
    private const uint MicrosoftSignedOnly = 1;

    [ModuleInitializer]
    internal static void AllowOnlyMicrosoftSignedLibraries()
    {
        var flags = MicrosoftSignedOnly;
        Native.SetProcessMitigationPolicy(ProcessSignaturePolicy, ref flags, sizeof(uint));
    }
}
