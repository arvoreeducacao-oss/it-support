using System.Text.Json;
using System.Text.Json.Serialization;

namespace Guard.Helper;

public sealed record DaemonMessage(
    string Type,
    string? Id,
    string? Kind,
    string? Asker,
    string? OperatorEmail,
    string? OperatorName,
    string? Reason,
    string? SelfText,
    string? SelfEmail,
    double? ExpiresAt,
    int? Minutes,
    double? AnswerSeconds,
    bool? Open,
    double? Until,
    string? Challenge,
    string? Setup);

public sealed record HelperMessage(string Type, string? Id = null, string? Decision = null, string? Signature = null, string? Problem = null);

public static class Wire
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };
}
