using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Security.Principal;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Guard.Helper;

public sealed class DaemonLink
{
    private const string PipePrefix = @"\\.\pipe\";
    private const int MaxLine = 64 * 1024;
    private const string HelloLine = "{\"type\":\"hello\"}";
    private readonly string pipeName;
    private readonly SemaphoreSlim writeLock = new(1, 1);
    private NamedPipeClientStream? stream;

    public event Action<DaemonMessage>? Message;
    public event Action? Disconnected;

    public DaemonLink(string pipePath)
    {
        pipeName = pipePath.StartsWith(PipePrefix, StringComparison.OrdinalIgnoreCase) ? pipePath[PipePrefix.Length..] : pipePath;
    }

    public void Start()
    {
        Task.Run(LoopAsync);
    }

    public void Send(HelperMessage message)
    {
        var data = JsonSerializer.SerializeToUtf8Bytes(message, Wire.Options);
        _ = WriteAsync(data);
    }

    private async Task WriteAsync(byte[] data)
    {
        await writeLock.WaitAsync();
        try
        {
            var current = stream;
            if (current == null)
            {
                return;
            }
            await current.WriteAsync(data);
            await current.WriteAsync(new byte[] { (byte)'\n' });
            await current.FlushAsync();
        }
        catch (Exception)
        {
        }
        finally
        {
            writeLock.Release();
        }
    }

    private static bool ServedBySystem(NamedPipeClientStream pipe)
    {
        return Native.GetNamedPipeServerSessionId(pipe.SafePipeHandle.DangerousGetHandle(), out var session) && session == 0;
    }

    private async Task LoopAsync()
    {
        while (true)
        {
            try
            {
                using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Identification);
                await pipe.ConnectAsync(2000);
                if (ServedBySystem(pipe))
                {
                    await pipe.WriteAsync(Encoding.UTF8.GetBytes(HelloLine + "\n"));
                    await pipe.FlushAsync();
                    stream = pipe;
                    await ReadAsync(pipe);
                }
            }
            catch (Exception)
            {
            }
            finally
            {
                await writeLock.WaitAsync();
                var wasConnected = stream != null;
                stream = null;
                writeLock.Release();
                if (wasConnected)
                {
                    Disconnected?.Invoke();
                }
            }
            await Task.Delay(2000);
        }
    }

    private async Task ReadAsync(Stream pipe)
    {
        var buffer = new byte[4096];
        var pending = new MemoryStream();
        while (true)
        {
            var count = await pipe.ReadAsync(buffer);
            if (count == 0)
            {
                return;
            }
            for (var index = 0; index < count; index++)
            {
                if (buffer[index] != (byte)'\n')
                {
                    pending.WriteByte(buffer[index]);
                    continue;
                }
                Deliver(pending.ToArray());
                pending.SetLength(0);
            }
            if (pending.Length > MaxLine)
            {
                return;
            }
        }
    }

    private void Deliver(byte[] line)
    {
        try
        {
            var message = JsonSerializer.Deserialize<DaemonMessage>(Encoding.UTF8.GetString(line), Wire.Options);
            if (message != null)
            {
                Message?.Invoke(message);
            }
        }
        catch (JsonException)
        {
        }
    }
}
