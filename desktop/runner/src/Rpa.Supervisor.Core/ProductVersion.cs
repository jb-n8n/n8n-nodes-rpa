using System.Reflection;

namespace Rpa.Supervisor.Core;

/// <summary>
/// The product's version as the build wrote it from desktop/Directory.Build.props: major.minor.patch, or
/// major.minor.patch-beta.N for a pre-release. The assembly version (Assembly.GetName().Version) has four numbers and
/// no suffix, so it cannot tell a pre-release from its final release; the informational version holds the whole text
/// (the SDK may add "+&lt;source revision&gt;", which is not part of the version).
/// </summary>
public static class ProductVersion
{
    /// <summary>The version an assembly was built with, as heartbeats report it; "0.0.0" when it has none.</summary>
    public static string Of(Assembly assembly) =>
        FromInformational(assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion);

    /// <summary>The informational version without its "+" build metadata; "0.0.0" when it is empty.</summary>
    public static string FromInformational(string? informational)
    {
        var text = informational?.Split('+')[0];
        return string.IsNullOrWhiteSpace(text) ? "0.0.0" : text;
    }
}
