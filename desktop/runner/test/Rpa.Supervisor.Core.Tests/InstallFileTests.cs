using System.Text.Json.Nodes;

namespace Rpa.Supervisor.Core.Tests;

public sealed class InstallFileTests
{
    private const string StateFile = @"C:\ProgramData\RPA Runner\supervisor\supervisor-state.json";
    private const string Machine = "BOTPC";

    private static JsonObject Unattended() => new()
    {
        ["version"] = "0.2.0",
        ["mode"] = "unattended",
        ["user"] = "rpabot",
        ["runnerPort"] = 8765,
        ["browserPort"] = 3000,
        ["runnerInnerPort"] = 18765,
        ["browserInnerPort"] = 13000,
        ["idleSeconds"] = 60,
        ["listenAddresses"] = new JsonArray("10.0.0.5", "127.0.0.1"),
    };

    private static SupervisorOptions? Read(JsonObject install) => InstallFile.ToOptions(install.ToJsonString(), StateFile, Machine);

    private static string Refused(JsonObject install) => Assert.Throws<InvalidDataException>(() => Read(install)).Message;

    [Fact]
    public void An_unattended_install_becomes_the_supervisor_s_options()
    {
        var options = Read(Unattended())!;

        Assert.Equal("rpabot", options.User);
        Assert.Equal([new PortMap(8765, 18765), new PortMap(3000, 13000)], options.Ports);
        Assert.Equal(["10.0.0.5", "127.0.0.1"], options.ListenAddresses);
        Assert.Equal(60, options.IdleSeconds);
        Assert.Equal(StateFile, options.StateFile);
    }

    [Fact]
    public void Without_browserPort_only_the_runner_is_proxied()
    {
        var install = Unattended();
        install.Remove("browserPort");
        install.Remove("browserInnerPort");

        Assert.Equal([new PortMap(8765, 18765)], Read(install)!.Ports);
    }

    [Fact]
    public void Without_idleSeconds_and_listenAddresses_the_defaults_apply()
    {
        var install = Unattended();
        install.Remove("idleSeconds");
        install.Remove("listenAddresses");

        var options = Read(install)!;
        Assert.Equal(15, options.IdleSeconds);
        Assert.Equal(["0.0.0.0"], options.ListenAddresses);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("autoSignIn")]
    [InlineData("Unattended")]
    public void Any_other_mode_gives_no_options(string? mode)
    {
        var install = Unattended();
        install["mode"] = mode;
        if (mode is null) install.Remove("mode");

        Assert.Null(Read(install));
    }

    [Fact]
    public void Today_s_install_file_without_a_mode_gives_no_options()
    {
        var install = new JsonObject { ["version"] = "0.2.0", ["user"] = "rpabot", ["runnerPort"] = 8765, ["browserPort"] = 3000 };

        Assert.Null(Read(install));
    }

    [Theory]
    [InlineData("unattended")]
    [InlineData("signedIn")]
    public void Connection_outbound_turns_the_connector_on_in_any_mode(string mode)
    {
        var install = Unattended();
        install["mode"] = mode;
        install["connection"] = "outbound";

        Assert.True(InstallFile.IsOutbound(install.ToJsonString()));
    }

    [Theory]
    [InlineData("inbound")]
    [InlineData(null)]
    public void Connection_inbound_or_null_turns_no_connector_on(string? connection)
    {
        var install = Unattended();
        install["connection"] = connection;

        Assert.False(InstallFile.IsOutbound(install.ToJsonString()));
    }

    [Fact]
    public void Without_connection_there_is_no_connector()
    {
        Assert.False(InstallFile.IsOutbound(Unattended().ToJsonString()));
    }

    [Theory]
    [InlineData("\"Outbound\"")]
    [InlineData("\"relay\"")]
    [InlineData("true")]
    [InlineData("1")]
    [InlineData("[\"outbound\"]")]
    [InlineData("\"\"")]
    public void Any_other_connection_is_refused(string connection)
    {
        var install = Unattended();
        install["connection"] = JsonNode.Parse(connection);

        Assert.Equal("install.json: connection must be \"outbound\" or \"inbound\".",
            Assert.Throws<InvalidDataException>(() => InstallFile.IsOutbound(install.ToJsonString())).Message);
    }

    [Theory]
    [InlineData("{ \"connection\": ", "install.json is not valid JSON")]
    [InlineData("[\"outbound\"]", "install.json is not a JSON object.")]
    [InlineData("\"outbound\"", "install.json is not a JSON object.")]
    public void The_connection_of_a_file_that_is_not_a_JSON_object_is_refused(string json, string start)
    {
        Assert.StartsWith(start, Assert.Throws<InvalidDataException>(() => InstallFile.IsOutbound(json)).Message);
    }

    [Fact]
    public void A_file_that_is_not_JSON_is_refused()
    {
        var message = Assert.Throws<InvalidDataException>(() => InstallFile.ToOptions("{ \"mode\": ", StateFile, Machine)).Message;
        Assert.StartsWith("install.json is not valid JSON", message);
    }

    [Fact]
    public void A_missing_user_is_refused()
    {
        var install = Unattended();
        install.Remove("user");

        Assert.Equal(@"install.json: user must name a local Windows user of this machine (name, .\name or BOTPC\name) or a domain user (DOMAIN\name), the name at most 20 characters and the domain's short name at most 15 without a dot.",
            Refused(install));
    }

    [Theory]
    [InlineData(@".\rpabot")]
    [InlineData(@"BOTPC\rpabot")]
    [InlineData(@"botpc\rpabot")]
    public void A_user_written_with_this_machine_s_name_or_a_dot_is_the_plain_name(string user)
    {
        // As the installer writes a local user today.
        var install = Unattended();
        install["user"] = user;

        Assert.Equal("rpabot", Read(install)!.User);
    }

    [Theory]
    [InlineData(@"BOTPC\CORP\rpabot")]
    [InlineData(@"BOTPC\")]
    [InlineData("rpabot@corp.example")]
    [InlineData("")]
    [InlineData("rpa\nbot")]
    [InlineData("a-name-longer-than-twenty")]
    [InlineData(@"\rpabot")]
    [InlineData(@"CORP\")]
    [InlineData(@"CORP\a-name-longer-than-twenty")]
    [InlineData(@"corp.example.com\rpabot")]
    [InlineData(@"A-DOMAIN-OF-16-CH\rpabot")]
    [InlineData(@"CO:RP\rpabot")]
    [InlineData("CO\u0001RP\\rpabot")]
    public void A_user_that_is_not_a_local_name_or_DOMAIN_name_is_refused(string user)
    {
        var install = Unattended();
        install["user"] = user;

        Assert.StartsWith("install.json: user must name a local Windows user of this machine", Refused(install));
    }

    [Theory]
    [InlineData(@"CORP\rpabot", "CORP", "rpabot")]
    [InlineData(@"corp-eu\svc-rpa-07", "corp-eu", "svc-rpa-07")]
    public void A_domain_user_is_kept_as_DOMAIN_name_and_splits_into_its_domain_and_name(string user, string domain, string name)
    {
        // The installer writes a domain user as it was given (-User DOMAIN\name): the supervisor signs it in with its
        // domain, and lists its sessions by the name.
        var install = Unattended();
        install["user"] = user;

        var options = Read(install)!;
        Assert.Equal(user, options.User);
        Assert.Equal((domain, name), InstallFile.Account(options.User));
    }

    [Fact]
    public void A_local_user_splits_into_this_machine_and_its_name()
    {
        Assert.Equal((".", "rpabot"), InstallFile.Account(Read(Unattended())!.User));
    }

    [Fact]
    public void Without_a_screen_size_the_desktop_is_1280_by_800()
    {
        var options = Read(Unattended())!;

        Assert.Equal((1280, 800), (options.ScreenWidth, options.ScreenHeight));
    }

    [Theory]
    [InlineData(1920, 1080)]
    [InlineData(640, 480)]
    [InlineData(4096, 4096)]
    public void ScreenWidth_and_screenHeight_set_the_desktop_size(int width, int height)
    {
        var install = Unattended();
        install["screenWidth"] = width;
        install["screenHeight"] = height;

        var options = Read(install)!;
        Assert.Equal((width, height), (options.ScreenWidth, options.ScreenHeight));
    }

    [Theory]
    [InlineData("1920", null)]
    [InlineData(null, "1080")]
    [InlineData("639", "480")]
    [InlineData("640", "479")]
    [InlineData("4097", "1080")]
    [InlineData("1920", "4097")]
    [InlineData("\"1920\"", "1080")]
    [InlineData("1920.5", "1080")]
    public void A_screen_size_that_is_not_two_whole_numbers_in_range_is_refused(string? width, string? height)
    {
        var install = Unattended();
        if (width is not null) install["screenWidth"] = JsonNode.Parse(width);
        if (height is not null) install["screenHeight"] = JsonNode.Parse(height);

        Assert.Equal("install.json: screenWidth and screenHeight go together: whole numbers from 640 to 4096 and from 480 to 4096 (pixels), or neither for 1280 x 800.",
            Refused(install));
    }

    [Theory]
    [InlineData("runnerPort")]
    [InlineData("runnerInnerPort")]
    public void A_missing_runner_port_is_refused(string field)
    {
        var install = Unattended();
        install.Remove(field);

        Assert.Equal($"install.json: {field} must be a port number from 1 to 65535.", Refused(install));
    }

    [Theory]
    [InlineData(0)]
    [InlineData(65536)]
    public void A_port_out_of_range_is_refused(int port)
    {
        var install = Unattended();
        install["browserInnerPort"] = port;

        Assert.Equal("install.json: browserInnerPort must be a port number from 1 to 65535.", Refused(install));
    }

    [Fact]
    public void A_port_written_as_text_is_refused()
    {
        var install = Unattended();
        install["runnerPort"] = "8765";

        Assert.Equal("install.json: runnerPort must be a port number from 1 to 65535.", Refused(install));
    }

    [Fact]
    public void A_browserPort_without_browserInnerPort_is_refused()
    {
        var install = Unattended();
        install.Remove("browserInnerPort");

        Assert.Equal("install.json: browserInnerPort must be a port number from 1 to 65535.", Refused(install));
    }

    [Theory]
    [InlineData("runnerInnerPort", 8765)]
    [InlineData("browserPort", 8765)]
    [InlineData("browserInnerPort", 18765)]
    public void Ports_that_are_not_all_different_are_refused(string field, int port)
    {
        // A proxy that listened on its own target port would pass each connection to itself.
        var install = Unattended();
        install[field] = port;

        Assert.Equal("install.json: the ports the RPA Supervisor listens on and the ports it passes connections to must all be different.",
            Refused(install));
    }

    [Theory]
    [InlineData(-1)]
    [InlineData(86401)]
    public void An_idleSeconds_out_of_range_is_refused(int seconds)
    {
        var install = Unattended();
        install["idleSeconds"] = seconds;

        Assert.Equal("install.json: idleSeconds must be a whole number from 0 to 86400.", Refused(install));
    }

    [Fact]
    public void A_listen_address_that_is_not_an_IP_address_is_refused()
    {
        var install = Unattended();
        install["listenAddresses"] = new JsonArray("0.0.0.0", "bot.example");

        Assert.Equal("install.json: listenAddresses must be a list of IP addresses.", Refused(install));
    }

    [Fact]
    public void An_empty_list_of_listen_addresses_is_refused()
    {
        var install = Unattended();
        install["listenAddresses"] = new JsonArray();

        Assert.Equal("install.json: listenAddresses must be a list of IP addresses.", Refused(install));
    }
}
