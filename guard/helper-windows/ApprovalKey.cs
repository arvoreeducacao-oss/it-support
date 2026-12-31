using System;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Windows.Foundation;
using Windows.Security.Credentials;
using Windows.Security.Cryptography;
using Windows.Security.Cryptography.Core;

namespace Guard.Helper;

public enum SignStatus
{
    Signed,
    Cancelled,
    Unusable,
}

public sealed record SignOutcome(SignStatus Status, string? Signature = null, string? Problem = null);

public sealed class ApprovalKey
{
    public const string EnrollArgument = "--enroll";
    public const string Algorithm = "RS256";
    private static string KeyName => Brand.ApprovalKeyName;
    private const int NoWindowsHello = 4;
    private const int PersonCancelled = 5;
    private const int Failed = 6;
    private IAsyncOperation<KeyCredentialOperationResult>? signing;
    private bool cancelled;

    private static string Base64Url(byte[] data) => Convert.ToBase64String(data).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static void Print(string text, bool error = false)
    {
        using var stream = error ? Console.OpenStandardError() : Console.OpenStandardOutput();
        var bytes = Encoding.UTF8.GetBytes(text + "\n");
        stream.Write(bytes, 0, bytes.Length);
    }

    public static async Task<int> CheckAvailableAsync()
    {
        if (await KeyCredentialManager.IsSupportedAsync())
        {
            return 0;
        }
        Print("Windows Hello is not set up for this account", true);
        return NoWindowsHello;
    }

    public static async Task<int> EnrollAsync()
    {
        var created = await KeyCredentialManager.RequestCreateAsync(KeyName, KeyCredentialCreationOption.ReplaceExisting);
        if (created.Status == KeyCredentialStatus.UserCanceled || created.Status == KeyCredentialStatus.UserPrefersPassword)
        {
            Print("the person cancelled creating the approval key", true);
            return PersonCancelled;
        }
        if (created.Status != KeyCredentialStatus.Success)
        {
            Print("creating the approval key failed: " + created.Status, true);
            return Failed;
        }
        CryptographicBuffer.CopyToByteArray(created.Credential.RetrievePublicKey(CryptographicPublicKeyBlobType.X509SubjectPublicKeyInfo), out var publicKey);
        Print(JsonSerializer.Serialize(new { algorithm = Algorithm, publicKey = Base64Url(publicKey) }));
        return 0;
    }

    public async Task<SignOutcome> SignAsync(string challenge)
    {
        var opened = await KeyCredentialManager.OpenAsync(KeyName);
        if (cancelled)
        {
            return new SignOutcome(SignStatus.Cancelled);
        }
        if (opened.Status != KeyCredentialStatus.Success)
        {
            return new SignOutcome(SignStatus.Unusable, Problem: "opening the approval key: " + opened.Status);
        }
        signing = opened.Credential.RequestSignAsync(CryptographicBuffer.ConvertStringToBinary(challenge, BinaryStringEncoding.Utf8));
        var signed = await signing;
        switch (signed.Status)
        {
            case KeyCredentialStatus.Success:
                CryptographicBuffer.CopyToByteArray(signed.Result, out var signature);
                return new SignOutcome(SignStatus.Signed, Base64Url(signature));
            case KeyCredentialStatus.UserCanceled:
            case KeyCredentialStatus.UserPrefersPassword:
            case KeyCredentialStatus.SecurityDeviceLocked:
                return new SignOutcome(SignStatus.Cancelled);
            default:
                return new SignOutcome(SignStatus.Unusable, Problem: "signing with the approval key: " + signed.Status);
        }
    }

    public void Cancel()
    {
        cancelled = true;
        try
        {
            signing?.Cancel();
        }
        catch (Exception)
        {
        }
    }
}
