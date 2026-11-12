namespace Earful.Tests;

public class RateLimitKeyTests
{
    /// <summary>Exact same vectors as the TypeScript test, plus the /64 rotation test.</summary>
    [Theory]
    [InlineData("203.0.113.7", "203.0.113.7")]
    [InlineData(" 203.0.113.7 ", "203.0.113.7")]
    [InlineData("::ffff:203.0.113.7", "203.0.113.7")]
    [InlineData("::FFFF:CB00:7107", "203.0.113.7")]
    [InlineData("2001:db8:0:1:abcd::1", "2001:db8:0:1::/64")]
    [InlineData("2001:DB8:0000:0001:FFFF:FFFF:FFFF:FFFF", "2001:db8:0:1::/64")]
    [InlineData("2001:db8::", "2001:db8:0:0::/64")]
    [InlineData("::1", "0:0:0:0::/64")]
    [InlineData("[2001:db8:0:1::5]", "2001:db8:0:1::/64")]
    [InlineData("fe80::1%eth0", "fe80:0:0:0::/64")]
    [InlineData(null, "unknown")]
    [InlineData("", "unknown")]
    [InlineData("not an ip", "unknown")]
    [InlineData("203.0.113.7, 10.0.0.1", "unknown")]
    [InlineData("1.2.3.256", "unknown")]
    [InlineData("2001:db8::1::2", "unknown")]
    [InlineData("2001:db8:0:1:2:3:4:5:6", "unknown")]
    [InlineData("1g::1", "unknown")]
    [InlineData(":1::2", "unknown")]
    [InlineData("1::2:", "unknown")]
    [InlineData(":::1", "unknown")]
    [InlineData("\u0661.\u0662.\u0663.\u0664", "unknown")]
    public void ForIp_strings(string? input, string expected)
    {
        Assert.Equal(expected, RateLimitKeys.ForIp(input));
    }

    /// <summary>What ASP.NET gives as RemoteIpAddress: dual-stack sockets report IPv4 clients as IPv4-mapped IPv6.</summary>
    [Theory]
    [InlineData("203.0.113.7", "203.0.113.7")]
    [InlineData("::ffff:203.0.113.7", "203.0.113.7")]
    [InlineData("2001:db8:0:1:abcd::1", "2001:db8:0:1::/64")]
    [InlineData("fe80::1%4", "fe80:0:0:0::/64")]
    public void ForIp_addresses(string address, string expected)
    {
        Assert.Equal(expected, RateLimitKeys.ForIp(System.Net.IPAddress.Parse(address)));
        Assert.Equal("unknown", RateLimitKeys.ForIp((System.Net.IPAddress?)null));
    }

    /// <summary>Every address of one /64 lands in the same bucket — rotation gains nothing.</summary>
    [Fact]
    public void ForIp_ipv6_rotation()
    {
        var keys = new HashSet<string>();
        for (var i = 1; i <= 50; i++)
        {
            keys.Add(RateLimitKeys.ForIp($"2001:db8:0:1::{i:x}"));
        }
        Assert.Single(keys);
        Assert.Contains("2001:db8:0:1::/64", keys);
    }
}
