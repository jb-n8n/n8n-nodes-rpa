using System.Globalization;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>What rpa status shows after "Connection to RPA Control: ": whether the RPA Supervisor is connected now and,
/// when it is not, since when and the last reason.</summary>
public sealed class ControlStatusTests
{
    private static readonly DateTimeOffset At = DateTimeOffset.Parse("2026-12-04T10:41:07+01:00", CultureInfo.InvariantCulture);

    [Fact]
    public void Connected_names_the_machine_and_its_pool_and_since_when_in_UTC() =>
        Assert.Equal("connected as bot-01 in pool finance, since 2026-12-04 09:41:07 UTC",
            ControlStatus.Connected(new ConnectorWelcome("bot-01", "finance"), At));

    [Theory]
    [InlineData(ControlReconnect.Retry, "not connected: at 2026-12-04 09:41:07 UTC the connection ended: no answer within 10 s. It connects again")]
    [InlineData(ControlReconnect.Pending, "not connected: at 2026-12-04 09:41:07 UTC RPA Control did not take this machine: no answer within 10 s. It tries again")]
    [InlineData(ControlReconnect.Parked, "not connected: at 2026-12-04 09:41:07 UTC RPA Control said this machine is revoked or its name released (no answer within 10 s). It asks again later; the supervisor's log says more")]
    public void Not_connected_says_when_and_the_last_reason(string action, string expected) =>
        Assert.Equal(expected, ControlStatus.Waiting(new ConnectorRetry(action, TimeSpan.FromSeconds(5), 0, "no answer within 10 s."), At));

    [Fact]
    public void Before_the_first_welcome_and_when_the_settings_cannot_be_read_it_says_not_connected()
    {
        Assert.Equal("not connected yet: the RPA Supervisor started to connect at 2026-12-04 09:41:07 UTC", ControlStatus.Connecting(At));
        Assert.Equal("not connected: at 2026-12-04 09:41:07 UTC the RPA Supervisor could not read its connection settings or machine key: the key is gone. It reads them again",
            ControlStatus.NotRead("the key is gone.", At));
        Assert.StartsWith("not connected: at 2026-12-04 09:41:07 UTC the connection to RPA Control stopped (InvalidOperationException).",
            ControlStatus.Stopped("InvalidOperationException", At));
    }
}
