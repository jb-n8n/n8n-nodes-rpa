using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Rpa.Supervisor.Core;

namespace Rpa.Supervisor;

/// <summary>The machine's sessions, through the Remote Desktop Services API (wtsapi32).</summary>
internal sealed class WindowsSessions : ISessions
{
    // A session ended in the middle of its logon goes only after about 30 s, when Windows gives up on it.
    private static readonly TimeSpan SignOutLimit = TimeSpan.FromSeconds(45);
    private static readonly TimeSpan SignOutRepeat = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan RecentSignOut = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(250);
    private static readonly TimeSpan ReadRetry = TimeSpan.FromMilliseconds(100);
    private const int ReadTries = 3;

    private readonly ConcurrentDictionary<uint, long> _signOuts = new();

    /// <summary>Every session of the user's own account (a local user's name, a local user's domain being this
    /// machine's name, or DOMAIN\name) in any state, the console session included. Throws when a session that is still
    /// listed cannot be read.</summary>
    public IReadOnlyList<SessionInfo> ForUser(string user) =>
        All().Where(s => s.IsOf(user, Environment.MachineName)).ToArray();

    /// <summary>Every session of a user of that name, of this machine or of any domain, in any state: a local and a
    /// domain user of the same name both count, since this listing only makes the supervisor refuse.</summary>
    public IReadOnlyList<SessionInfo> WithName(string user) => All().Where(s => s.HasName(user)).ToArray();

    /// <summary>Signs the session out without waiting in Windows, then waits up to 45 s until it is no longer listed,
    /// asking again every 5 s. While it goes away a session can be listed and not readable for a moment; during this
    /// wait that counts as still there. Throws when Windows refuses or the session is still there at the end.</summary>
    public async Task SignOutAsync(uint sessionId, CancellationToken ct)
    {
        if (All().FirstOrDefault(s => s.Id == sessionId) is not { } session) return;
        _signOuts[sessionId] = Environment.TickCount64;
        var waited = Stopwatch.StartNew();
        var asked = TimeSpan.Zero;
        LogOff(session);
        while (StillListed(session))
        {
            if (waited.Elapsed > SignOutLimit)
                throw new TimeoutException($"Session {sessionId} was still there {SignOutLimit.TotalSeconds:0} s after it was signed out.");
            if (waited.Elapsed - asked >= SignOutRepeat)
            {
                asked = waited.Elapsed;
                try
                {
                    LogOff(session);
                }
                catch (Win32Exception)
                {
                    // The first request may still be under way; the wait decides.
                }
            }
            await Task.Delay(Poll, ct);
        }
    }

    /// <summary>Whether this process signed the session out in the last minute: its Remote Desktop connection then
    /// ends as a matter of course.</summary>
    public bool SignedOutRecently(uint sessionId) =>
        _signOuts.TryGetValue(sessionId, out var at) && Environment.TickCount64 - at < RecentSignOut.TotalMilliseconds;

    private static void LogOff(SessionInfo session)
    {
        if (WTSLogoffSession(IntPtr.Zero, session.Id, false)) return;
        var error = new Win32Exception();
        if (!Listed(session)) return;
        throw new Win32Exception(error.NativeErrorCode, $"Windows did not sign session {session.Id} out: {error.Message}");
    }

    // During a sign-out wait: a session that cannot be read is still going ("The tag is invalid" was seen 0.2 s into a
    // sign-out); the time limit decides.
    private static bool StillListed(SessionInfo session)
    {
        try
        {
            return Listed(session);
        }
        catch (Win32Exception)
        {
            return true;
        }
    }

    // A session is told apart by its id and its logon time together: Windows reuses ids.
    private static bool Listed(SessionInfo session) =>
        All().Any(s => s.Id == session.Id && s.LogonTime == session.LogonTime);

    /// <summary>Every session that has a user.</summary>
    private static List<SessionInfo> All()
    {
        var sessions = new List<SessionInfo>();
        foreach (var id in Ids())
            if (Query(id) is { } session) sessions.Add(session);
        return sessions;
    }

    private static List<uint> Ids()
    {
        if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out var buffer, out var count)) throw new Win32Exception();
        try
        {
            var size = Marshal.SizeOf<WTS_SESSION_INFO>();
            var ids = new List<uint>(count);
            for (var i = 0; i < count; i++) ids.Add(Marshal.PtrToStructure<WTS_SESSION_INFO>(buffer + i * size).SessionId);
            return ids;
        }
        finally
        {
            WTSFreeMemory(buffer);
        }
    }

    // One session's user, its domain, state and logon time, read together; null when it has no user or is gone since the listing.
    // A session that is going away can fail a read for a moment before it leaves the list, so a failed read is tried
    // again; one that is still listed and still cannot be read throws: it might be the user's.
    private static SessionInfo? Query(uint id)
    {
        IntPtr buffer;
        for (var tries = 1; !WTSQuerySessionInformation(IntPtr.Zero, id, WTSSessionInfoEx, out buffer, out _); tries++)
        {
            var error = new Win32Exception();
            if (!Ids().Contains(id)) return null;
            if (tries == ReadTries) throw new Win32Exception(error.NativeErrorCode, $"Session {id} could not be read: {error.Message}");
            Thread.Sleep(ReadRetry);
        }
        try
        {
            var info = Marshal.PtrToStructure<WTSINFOEXW>(buffer);
            if (info.Level != 1) throw new Win32Exception($"Session {id} could not be read: Windows answered with level {info.Level}.");
            if (string.IsNullOrEmpty(info.Data.UserName)) return null;
            var state = info.Data.SessionState switch
            {
                WTSActive => SessionState.Active,
                WTSDisconnected => SessionState.Disconnected,
                _ => SessionState.Other,
            };
            return new SessionInfo(id, info.Data.UserName, state, new DateTimeOffset(DateTime.FromFileTimeUtc(info.Data.LogonTime)),
                info.Data.DomainName ?? "");
        }
        finally
        {
            WTSFreeMemory(buffer);
        }
    }

    private const int WTSSessionInfoEx = 25;
    private const int WTSActive = 0;
    private const int WTSDisconnected = 4;

    [StructLayout(LayoutKind.Sequential)]
    private struct WTS_SESSION_INFO
    {
        public uint SessionId;
        public IntPtr pWinStationName;
        public int State;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WTSINFOEXW
    {
        public uint Level;
        public WTSINFOEX_LEVEL1_W Data;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WTSINFOEX_LEVEL1_W
    {
        public uint SessionId;
        public int SessionState;
        public int SessionFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 33)] public string WinStationName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string UserName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 18)] public string DomainName;
        public long LogonTime;
        public long ConnectTime;
        public long DisconnectTime;
        public long LastInputTime;
        public long CurrentTime;
        public uint IncomingBytes;
        public uint OutgoingBytes;
        public uint IncomingFrames;
        public uint OutgoingFrames;
        public uint IncomingCompressedBytes;
        public uint OutgoingCompressedBytes;
    }

    [DllImport("wtsapi32.dll", SetLastError = true, EntryPoint = "WTSEnumerateSessionsW")]
    private static extern bool WTSEnumerateSessions(IntPtr server, int reserved, int version, out IntPtr info, out int count);

    [DllImport("wtsapi32.dll", SetLastError = true, EntryPoint = "WTSQuerySessionInformationW")]
    private static extern bool WTSQuerySessionInformation(IntPtr server, uint session, int infoClass, out IntPtr buffer, out int bytes);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr memory);

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSLogoffSession(IntPtr server, uint session, bool wait);
}
