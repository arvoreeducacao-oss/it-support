using System.Linq;
using System.Reflection;

namespace Guard.Helper;

public static class Brand
{
    public static string Product => Value("GuardProduct");
    public static string ApprovalKeyName => Value("GuardApprovalKeyName");
    public static string PipeName => Value("GuardPipeName");
    public static string IndicatorName => Value("GuardIndicatorName");

    private static string Value(string key) =>
        typeof(Brand).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().First(attribute => attribute.Key == key).Value!;
}
