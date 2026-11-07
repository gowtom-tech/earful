using System.Text;
using System.Text.RegularExpressions;

namespace FeedbackRelay;

/// <summary>Short refs: what notifications show and people quote.</summary>
public static partial class ReportRef
{
    /// <summary>
    /// A short ref or id prefix, with or without dashes, as a prefix of the dashed lowercase id
    /// ("3f2b8c1d4e" → "3f2b8c1d-4e"); null when it is not hex or too long.
    /// </summary>
    public static string? ToIdPrefix(string? value)
    {
        var hex = value?.Trim().Replace("-", "", StringComparison.Ordinal).ToLowerInvariant();
        if (string.IsNullOrEmpty(hex) || hex.Length > 32 || !Hex().IsMatch(hex))
            return null;
        var dashed = new StringBuilder(36);
        for (var i = 0; i < hex.Length; i++)
        {
            if (i is 8 or 12 or 16 or 20)
                dashed.Append('-');
            dashed.Append(hex[i]);
        }

        return dashed.ToString();
    }

    [GeneratedRegex("^[0-9a-f]+$")]
    private static partial Regex Hex();
}
