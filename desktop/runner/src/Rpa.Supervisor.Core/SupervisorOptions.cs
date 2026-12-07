namespace Rpa.Supervisor.Core;

/// <param name="User">The bot user the supervisor signs in: a local user's name, or DOMAIN\name for a domain user
/// (InstallFile.Account splits it).</param>
/// <param name="RunnerPort">The port the runner listens on, on 127.0.0.1, in the bot user's session: where each run RPA
/// Control opens is relayed.</param>
/// <param name="IdleSeconds">The session is signed out when no run has held it for this long; 0 signs it out as soon
/// as the last run ends.</param>
/// <param name="ReadySeconds">How long a run, and the installer's first sign-in, waits for the session and the runner
/// together.</param>
/// <param name="StateFile">The JSON file that names the session the supervisor created and its last failure; empty
/// keeps them in memory only.</param>
/// <param name="ScreenWidth">The width of the bot user's desktop, in pixels.</param>
/// <param name="ScreenHeight">Its height.</param>
public sealed record SupervisorOptions(string User, int RunnerPort,
    int IdleSeconds = 15, int ReadySeconds = 90, string StateFile = "",
    int ScreenWidth = InstallFile.DefaultScreenWidth, int ScreenHeight = InstallFile.DefaultScreenHeight);
