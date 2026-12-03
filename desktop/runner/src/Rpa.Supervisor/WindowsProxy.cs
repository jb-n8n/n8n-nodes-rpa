using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor;

/// <summary>
/// What Windows answers about proxies, for ProxySettings: the machine's WinHTTP proxy (WinHttpGetDefaultProxyConfiguration,
/// what netsh winhttp show proxy prints; not a user's Internet Options) and the answer of a PAC file for a URL
/// (WinHttpGetProxyForUrl, which fetches and runs the file, within 10 s for each part, with this machine's account when
/// the server that serves it over https asks, and with none over http; over https WinHTTP checks its certificate). Neither ever falls back to another route: what cannot be read or run throws
/// ControlRouteException.
/// </summary>
[SupportedOSPlatform("windows")]
internal sealed class WindowsProxy : IProxyMachine
{
    private const uint NoProxy = 1;
    private const uint NamedProxy = 3;
    private const uint AutoProxyConfigUrl = 0x00000002;
    private const int TimeoutMs = 10_000;

    public WinHttpProxy? ReadWinHttp()
    {
        if (!WinHttpGetDefaultProxyConfiguration(out var info))
            throw new ControlRouteException(ControlRouteProblem.Settings,
                $"The machine's WinHTTP proxy settings could not be read ({new Win32Exception(Marshal.GetLastWin32Error()).Message.TrimEnd('.')}).");
        try
        {
            if (info.AccessType != NamedProxy) return null;
            var proxy = Marshal.PtrToStringUni(info.Proxy);
            return string.IsNullOrWhiteSpace(proxy) ? null : new WinHttpProxy(proxy, Marshal.PtrToStringUni(info.Bypass));
        }
        finally
        {
            Free(info);
        }
    }

    public string? EvaluatePac(Uri pac, Uri url)
    {
        var target = new UriBuilder(url) { Scheme = url.Scheme is "https" or "wss" ? Uri.UriSchemeHttps : Uri.UriSchemeHttp, Port = url.Port }.Uri;
        var session = WinHttpOpen("RPA Supervisor", NoProxy, null, null, 0);
        if (session == IntPtr.Zero) throw PacFailed(pac, target, Marshal.GetLastWin32Error());
        try
        {
            WinHttpSetTimeouts(session, TimeoutMs, TimeoutMs, TimeoutMs, TimeoutMs);
            // This machine's account goes with the fetch only over https: a PAC server over http gets no credential.
            var options = new AutoProxyOptions { Flags = AutoProxyConfigUrl, AutoConfigUrl = pac.AbsoluteUri, AutoLogonIfChallenged = pac.Scheme == Uri.UriSchemeHttps };
            if (!WinHttpGetProxyForUrl(session, target.AbsoluteUri, ref options, out var info)) throw PacFailed(pac, target, Marshal.GetLastWin32Error());
            try
            {
                if (info.AccessType != NamedProxy) return null;
                var list = Marshal.PtrToStringUni(info.Proxy);
                return string.IsNullOrWhiteSpace(list) ? null : list;
            }
            finally
            {
                Free(info);
            }
        }
        finally
        {
            WinHttpCloseHandle(session);
        }
    }

    // WinHTTP's own errors (12000 to 12200) have names a search finds; Win32Exception has no text for them.
    private static ControlRouteException PacFailed(Uri pac, Uri target, int error)
    {
        var name = error switch
        {
            12002 => "ERROR_WINHTTP_TIMEOUT: it did not answer in time",
            12007 => "ERROR_WINHTTP_NAME_NOT_RESOLVED: its host name did not resolve",
            12029 => "ERROR_WINHTTP_CANNOT_CONNECT: nothing answered",
            12166 => "ERROR_WINHTTP_BAD_AUTO_PROXY_SCRIPT: the script failed",
            12167 => "ERROR_WINHTTP_UNABLE_TO_DOWNLOAD_SCRIPT: it could not be downloaded",
            12178 => "ERROR_WINHTTP_AUTO_PROXY_SERVICE_ERROR: the WinHTTP auto-proxy service failed",
            12180 => "ERROR_WINHTTP_AUTODETECTION_FAILED",
            _ => new Win32Exception(error).Message.TrimEnd('.'),
        };
        return new ControlRouteException(ControlRouteProblem.Settings,
            $"The PAC file {InstallProxy.Display(pac)} set for this machine could not be used for {target.Authority} (WinHTTP error {error}, {name}). Check that this machine can fetch it, or give the proxy's address in -Proxy (on a machine that is enrolled, with rpa set-route).");
    }

    private static void Free(ProxyInfo info)
    {
        if (info.Proxy != IntPtr.Zero) GlobalFree(info.Proxy);
        if (info.Bypass != IntPtr.Zero) GlobalFree(info.Bypass);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProxyInfo
    {
        public uint AccessType;
        public IntPtr Proxy;
        public IntPtr Bypass;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct AutoProxyOptions
    {
        public uint Flags;
        public uint AutoDetectFlags;
        [MarshalAs(UnmanagedType.LPWStr)] public string? AutoConfigUrl;
        public IntPtr Reserved;
        public uint ReservedNumber;
        [MarshalAs(UnmanagedType.Bool)] public bool AutoLogonIfChallenged;
    }

    [DllImport("winhttp.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WinHttpGetDefaultProxyConfiguration(out ProxyInfo info);

    [DllImport("winhttp.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr WinHttpOpen(string agent, uint accessType, string? proxy, string? bypass, uint flags);

    [DllImport("winhttp.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WinHttpSetTimeouts(IntPtr session, int resolve, int connect, int send, int receive);

    [DllImport("winhttp.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WinHttpGetProxyForUrl(IntPtr session, string url, ref AutoProxyOptions options, out ProxyInfo info);

    [DllImport("winhttp.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WinHttpCloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GlobalFree(IntPtr memory);
}

/// <summary>
/// DPAPI in machine scope (CryptProtectData with CRYPTPROTECT_LOCAL_MACHINE) for the proxy's credentials in
/// connection.json: what any account of this machine could unprotect, so the file's access rules (SYSTEM and
/// Administrators only, ProtectedFile) are what keeps it; on another machine it cannot be unprotected, so a copied file
/// gives nothing away. The plain bytes are cleared after use.
/// </summary>
[SupportedOSPlatform("windows")]
internal static class MachineSecret
{
    private const uint UiForbidden = 0x1;
    private const uint LocalMachine = 0x4;
    private static readonly byte[] Entropy = "RPA Runner proxy credential 1"u8.ToArray();

    public static string Protect(byte[] plain)
    {
        try
        {
            return Convert.ToBase64String(Call(plain, protect: true));
        }
        finally
        {
            CryptographicOperations.ZeroMemory(plain);
        }
    }

    /// <summary>The plain bytes; throws InvalidDataException when the text is not what Protect made on this machine.</summary>
    public static byte[] Unprotect(string text)
    {
        byte[] blob;
        try
        {
            blob = Convert.FromBase64String(text);
        }
        catch (FormatException)
        {
            throw new InvalidDataException("The proxy credential in connection.json is not one: give it again with rpa set-route -Proxy and its credentials.");
        }
        try
        {
            return Call(blob, protect: false);
        }
        catch (Win32Exception e)
        {
            throw new InvalidDataException($"The proxy credential in connection.json could not be unprotected on this machine ({e.Message.TrimEnd('.')}): give it again with rpa set-route -Proxy and its credentials.");
        }
    }

    private static byte[] Call(byte[] input, bool protect)
    {
        var inHandle = GCHandle.Alloc(input, GCHandleType.Pinned);
        var entropyHandle = GCHandle.Alloc(Entropy, GCHandleType.Pinned);
        try
        {
            var data = new DataBlob { Size = input.Length, Data = inHandle.AddrOfPinnedObject() };
            var entropy = new DataBlob { Size = Entropy.Length, Data = entropyHandle.AddrOfPinnedObject() };
            DataBlob output;
            var ok = protect
                ? CryptProtectData(ref data, null, ref entropy, IntPtr.Zero, IntPtr.Zero, UiForbidden | LocalMachine, out output)
                : CryptUnprotectData(ref data, IntPtr.Zero, ref entropy, IntPtr.Zero, IntPtr.Zero, UiForbidden, out output);
            if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                var result = new byte[output.Size];
                Marshal.Copy(output.Data, result, 0, output.Size);
                return result;
            }
            finally
            {
                if (!protect)
                {
                    for (var i = 0; i < output.Size; i++) Marshal.WriteByte(output.Data, i, 0);
                }
                LocalFree(output.Data);
            }
        }
        finally
        {
            inHandle.Free();
            entropyHandle.Free();
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DataBlob
    {
        public int Size;
        public IntPtr Data;
    }

    [DllImport("crypt32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptProtectData(ref DataBlob dataIn, string? description, ref DataBlob entropy, IntPtr reserved, IntPtr prompt, uint flags, out DataBlob dataOut);

    [DllImport("crypt32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptUnprotectData(ref DataBlob dataIn, IntPtr description, ref DataBlob entropy, IntPtr reserved, IntPtr prompt, uint flags, out DataBlob dataOut);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
}
