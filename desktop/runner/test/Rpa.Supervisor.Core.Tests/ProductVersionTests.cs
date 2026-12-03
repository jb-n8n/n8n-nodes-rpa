using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The version the supervisor reports in its heartbeats: the whole version of the build, a pre-release's
/// suffix included (the assembly version would say 0.3.0 for 0.3.0-beta.1).</summary>
public sealed class ProductVersionTests
{
    [Theory]
    [InlineData("0.3.0", "0.3.0")]
    [InlineData("0.3.0+3f2a9c1d", "0.3.0")]
    [InlineData("0.3.0-beta.1", "0.3.0-beta.1")]
    [InlineData("0.3.0-beta.1+3f2a9c1d4e5b6a7988", "0.3.0-beta.1")]
    [InlineData("0.3.0-beta.10", "0.3.0-beta.10")]
    [InlineData("", "0.0.0")]
    [InlineData(null, "0.0.0")]
    [InlineData("+abc", "0.0.0")]
    public void The_informational_version_is_the_version_without_its_build_metadata(string? informational, string expected) =>
        Assert.Equal(expected, ProductVersion.FromInformational(informational));

    [Theory]
    [InlineData("0.3.0")]
    [InlineData("0.3.0-beta.1")]
    [InlineData("0.3.0-beta.12")]
    public void A_heartbeat_accepts_the_version(string version) => Assert.True(ControlFormats.Matches("version", version));

    [Fact]
    public void The_assembly_that_carries_this_test_reports_a_version_a_heartbeat_accepts()
    {
        var version = ProductVersion.Of(typeof(ProductVersion).Assembly);
        Assert.True(ControlFormats.Matches("version", version), version);
    }
}
