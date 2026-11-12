using System.Globalization;
using System.Text.RegularExpressions;

namespace Earful;

/// <summary>
/// A rate-limit bucket key for a client IP address, for hosts that key the rate limiter by client:
/// one bucket per IPv4 address and one per IPv6 /64 (a single subscriber usually holds a whole /64,
/// so rotating addresses inside it would otherwise reset the limit).
///
/// - Dotted IPv4 → canonical dotted form.
/// - IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:XXXX:XXXX) → IPv4 dotted form.
/// - Plain IPv6 → first four 16-bit groups in lowercase hex, suffixed with <c>::/64</c>.
/// - Anything else (null, empty, malformed, a list) → <c>unknown</c>.
///
/// Inputs are trimmed, surrounding brackets are stripped, and a zone ID suffix (%eth0) is dropped.
/// </summary>
public static class RateLimitKeys
{
    private static readonly CultureInfo _invariant = CultureInfo.InvariantCulture;

    // ASCII digits only: \d would match other scripts' digits, which int.Parse then refuses.
    private static readonly Regex Dotted = new(@"^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex MappedDotted = new(@"^::ffff:([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$", RegexOptions.Compiled | RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);
    private static readonly Regex MappedHex = new(@"^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$", RegexOptions.Compiled | RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    /// <summary>Derives a rate-limit bucket key from an IP address string.</summary>
    /// <param name="ip">The raw IP address string (may be null, bracketed, or contain a zone ID).</param>
    /// <returns>A canonical key, or <c>unknown</c> for invalid / unrecognised input.</returns>
    public static string ForIp(string? ip)
    {
        if (ip == null)
        {
            return "unknown";
        }

        var s = ip.Trim();
        if (s.StartsWith('[') && s.EndsWith(']'))
        {
            s = s[1..^1];
        }

        var zoneIdx = s.IndexOf('%', StringComparison.Ordinal);
        if (zoneIdx != -1)
        {
            s = s[..zoneIdx];
        }

        if (s.Length == 0)
        {
            return "unknown";
        }

        // IPv4-mapped IPv6: ::ffff:a.b.c.d
        var mm = MappedDotted.Match(s);
        if (mm.Success && TryOctets(mm, out var octets))
        {
            return string.Join(".", octets);
        }

        // Hex-encoded IPv4-mapped: ::ffff:XXXX:XXXX
        var hm = MappedHex.Match(s);
        if (hm.Success)
        {
            var hi = ushort.Parse(hm.Groups[1].Value, NumberStyles.HexNumber, _invariant);
            var lo = ushort.Parse(hm.Groups[2].Value, NumberStyles.HexNumber, _invariant);
            return $"{(hi >> 8) & 0xff}.{hi & 0xff}.{(lo >> 8) & 0xff}.{lo & 0xff}";
        }

        // Dotted IPv4: four decimal octets
        var iv4 = Dotted.Match(s);
        if (iv4.Success && TryOctets(iv4, out var octets2))
        {
            return string.Join(".", octets2);
        }

        // Pure IPv6 → first four groups /64
        var groups = ParseIpv6(s);
        if (groups != null)
        {
            return string.Join(":", groups.Take(4).Select(g => g.ToString("x", _invariant))) + "::/64";
        }

        return "unknown";
    }

    /// <summary>Derives a rate-limit bucket key from an <see cref="System.Net.IPAddress"/>.</summary>
    /// <param name="address">The parsed IP address.</param>
    /// <returns>A canonical key, or <c>unknown</c> when the address is not IPv4 or IPv6.</returns>
    public static string ForIp(System.Net.IPAddress? address)
    {
        if (address == null)
        {
            return "unknown";
        }

        switch (address.AddressFamily)
        {
            case System.Net.Sockets.AddressFamily.InterNetwork:
                return address.ToString();

            case System.Net.Sockets.AddressFamily.InterNetworkV6:
                return ForIpV6(address);

            default:
                return "unknown";
        }
    }

    private static string ForIpV6(System.Net.IPAddress address)
    {
        // Dual-stack sockets report IPv4 clients as ::ffff:a.b.c.d: one bucket per IPv4 address.
        if (address.IsIPv4MappedToIPv6)
        {
            return address.MapToIPv4().ToString();
        }
        var bytes = address.GetAddressBytes();
        var groups = new int[4];
        for (var i = 0; i < 4; i++)
        {
            groups[i] = (bytes[i * 2] << 8) | bytes[i * 2 + 1];
        }
        return string.Join(":", groups.Select(g => g.ToString("x", _invariant))) + "::/64";
    }


    private static bool TryOctets(System.Text.RegularExpressions.Match m, out int[] octets)
    {
        octets = new int[4];
        for (var i = 1; i <= 4; i++)
        {
            var val = int.Parse(m.Groups[i].Value, _invariant);
            if (val < 0 || val > 255)
            {
                return false;
            }
            octets[i - 1] = val;
        }
        return true;
    }

    /// <summary>Parse a compressed or full IPv6 string into 8 groups. Returns null on failure.</summary>
    private static int[]? ParseIpv6(string s)
    {
        var dci = s.IndexOf("::", StringComparison.Ordinal);
        if (dci == -1)
        {
            return ParseIpv6Full(s);
        }

        // ":::" is not valid.
        if (dci == 0 && s.Length > 2 && s[2] == ':')
        {
            return null;
        }

        // Reject a second :: in the remainder.
        var rest = dci + 2 >= s.Length ? "" : s[(dci + 2)..];
        if (rest.Contains("::", StringComparison.Ordinal))
        {
            return null;
        }

        return ParseIpv6Compressed(s, dci);
    }

    private static int[]? ParseIpv6Full(string s)
    {
        var parts = s.Split(':');
        if (parts.Length != 8)
        {
            return null;
        }
        return ParseGroups(parts);
    }

    private static int[]? ParseIpv6Compressed(string s, int dci)
    {
        var left = dci == 0 ? Array.Empty<string>() : s[0..dci].Split(':');
        var right = dci + 2 >= s.Length ? Array.Empty<string>() : s[(dci + 2)..].Split(':');
        var total = left.Length + right.Length;
        if (total > 7)
        {
            return null;
        }

        var segs = new string[8];
        for (var i = 0; i < left.Length; i++)
        {
            segs[i] = left[i];
        }
        for (var i = left.Length; i < 8 - right.Length; i++)
        {
            segs[i] = "0";
        }
        var ri = 8 - right.Length;
        for (var i = 0; i < right.Length; i++)
        {
            segs[ri + i] = right[i];
        }
        return ParseGroups(segs);
    }

    private static int[]? ParseGroups(string[] segs)
    {
        var result = new int[8];
        for (var i = 0; i < 8; i++)
        {
            var seg = segs[i];
            if (seg.Length == 0 || seg.Length > 4)
            {
                return null;
            }
            if (!int.TryParse(seg, NumberStyles.HexNumber, _invariant, out var val) || val < 0 || val > 0xffff)
            {
                return null;
            }
            result[i] = val;
        }
        return result;
    }
}
