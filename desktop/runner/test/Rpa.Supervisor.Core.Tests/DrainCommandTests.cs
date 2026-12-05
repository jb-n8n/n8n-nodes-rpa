using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The arguments of RpaSupervisor.exe drain (DrainCommand.Parse). What the command does with the service's
/// events is in DataChannelTests, with the data channels it drains.</summary>
public sealed class DrainCommandTests
{
    private static string[] Args(string line) => line.Split(' ', StringSplitOptions.RemoveEmptyEntries);

    [Theory]
    [InlineData("", false, null)]
    [InlineData("--timeout 600", false, 600)]
    [InlineData("--timeout 0", false, 0)]
    [InlineData("--cancel", true, null)]
    public void A_drain_takes_a_timeout_in_whole_seconds_or_cancel_alone(string line, bool cancel, int? seconds)
    {
        var expected = new DrainArguments(cancel, seconds is { } s ? TimeSpan.FromSeconds(s) : null);

        Assert.Equal(expected, DrainCommand.Parse(Args(line)));
    }

    [Theory]
    [InlineData("--timeout")]
    [InlineData("--timeout -1")]
    [InlineData("--timeout +5")]
    [InlineData("--timeout 1.5")]
    [InlineData("--timeout 5s")]
    [InlineData("--timeout 99999999999")]
    [InlineData("--timeout 5 --timeout 6")]
    [InlineData("--cancel --cancel")]
    [InlineData("--cancel --timeout 5")]
    [InlineData("--timeout 5 --cancel")]
    [InlineData("--wait")]
    [InlineData("5")]
    public void Anything_else_is_a_wrong_argument(string line)
    {
        Assert.Null(DrainCommand.Parse(Args(line)));
    }

    [Fact]
    public void The_exit_codes_are_distinct()
    {
        Assert.Equal(
            new[] { 0, 1, 2, 3, 4 },
            new[] { DrainCommand.Done, DrainCommand.Refused, DrainCommand.WrongArguments, DrainCommand.Cancelled, DrainCommand.NoService });
    }
}
