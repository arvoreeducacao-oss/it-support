using System;
using System.Runtime.InteropServices;

namespace Guard.Helper;

public static class SessionLock
{
    private const int CurrentSession = -1;
    private const int SessionFlagsOffset = 16;

    public static bool IsLocked()
    {
        if (!Native.WTSQuerySessionInformation(IntPtr.Zero, CurrentSession, Native.WTSSessionInfoEx, out var buffer, out var bytes))
        {
            return false;
        }
        try
        {
            if (bytes < SessionFlagsOffset + 4)
            {
                return false;
            }
            return Marshal.ReadInt32(buffer, SessionFlagsOffset) == Native.WTS_SESSIONSTATE_LOCK;
        }
        finally
        {
            Native.WTSFreeMemory(buffer);
        }
    }
}
