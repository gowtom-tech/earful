package dev.earful;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * Rate-limit bucket keys for client addresses, for hosts that key the rate limiter by client (for
 * example {@code FeedbackServlet.Builder.clientKey(r -> RateLimitKeys.forIp(r.getRemoteAddr()))}
 * behind a proxy that sets the address). The same keys as {@code rateLimitKeyForIp}
 * in @earful-dev/core and {@code RateLimitKeys.ForIp} in Earful.Core.
 */
public final class RateLimitKeys {
    // ASCII digits only, as JavaScript's \d: other scripts' digits are not an address.
    private static final Pattern IPV4 =
            Pattern.compile("([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3})");
    private static final Pattern MAPPED_DOTTED =
            Pattern.compile(
                    "::ffff:([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3})",
                    Pattern.CASE_INSENSITIVE);
    private static final Pattern MAPPED_HEX =
            Pattern.compile("::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})", Pattern.CASE_INSENSITIVE);
    private static final Pattern HEX_GROUP = Pattern.compile("[0-9a-fA-F]{1,4}");

    private RateLimitKeys() {}

    /**
     * One bucket per IPv4 address and one per IPv6 /64 (a subscriber usually holds a whole /64, so
     * rotating addresses inside it would otherwise reset the limit). An IPv4 address in dotted
     * form; an IPv4-mapped IPv6 address as its IPv4 address; any other IPv6 address as its first
     * four groups, lowercase hex, then {@code ::/64}; anything else (null, empty, malformed, a
     * list) {@code unknown}. Input is trimmed, one pair of brackets and a zone id are dropped.
     */
    public static String forIp(@Nullable String ip) {
        if (ip == null) {
            return "unknown";
        }
        String s = ip.strip();
        if (s.startsWith("[") && s.endsWith("]")) {
            s = s.substring(1, s.length() - 1);
        }
        int zone = s.indexOf('%');
        if (zone >= 0) {
            s = s.substring(0, zone);
        }
        String ipv4 = ipv4(s);
        if (ipv4 != null) {
            return ipv4;
        }
        String slash64 = ipv6Slash64(s);
        return slash64 == null ? "unknown" : slash64;
    }

    /** The IPv4 address {@code s} is, or that an IPv4-mapped IPv6 {@code s} holds; else null. */
    private static @Nullable String ipv4(String s) {
        Matcher m = MAPPED_DOTTED.matcher(s);
        if (!m.matches()) {
            m = IPV4.matcher(s);
        }
        if (m.matches()) {
            return dotted(m);
        }
        Matcher hex = MAPPED_HEX.matcher(s);
        if (hex.matches()) {
            int hi = Integer.parseInt(hex.group(1), 16);
            int lo = Integer.parseInt(hex.group(2), 16);
            return ((hi >>> 8) & 0xff)
                    + "."
                    + (hi & 0xff)
                    + "."
                    + ((lo >>> 8) & 0xff)
                    + "."
                    + (lo & 0xff);
        }
        return null;
    }

    private static @Nullable String dotted(Matcher m) {
        List<String> parts = new ArrayList<>(4);
        for (int i = 1; i <= 4; i++) {
            int octet = Integer.parseInt(m.group(i));
            if (octet > 255) {
                return null;
            }
            parts.add(Integer.toString(octet));
        }
        return String.join(".", parts);
    }

    /**
     * An IPv6 address's first four groups in lowercase hex without leading zeros, then {@code
     * ::/64}; null when {@code s} is not an IPv6 address.
     */
    private static @Nullable String ipv6Slash64(String s) {
        String[] halves = s.split("::", -1);
        if (halves.length > 2) {
            return null;
        }
        List<String> left = side(halves[0]);
        List<String> right = halves.length == 2 ? side(halves[1]) : List.of();
        if (halves.length == 2 && left.size() + right.size() > 7) {
            return null;
        }
        List<String> all = new ArrayList<>(left);
        if (halves.length == 2) {
            all.addAll(java.util.Collections.nCopies(8 - left.size() - right.size(), "0"));
            all.addAll(right);
        }
        if (all.size() != 8 || !all.stream().allMatch(g -> HEX_GROUP.matcher(g).matches())) {
            return null;
        }
        List<String> first = new ArrayList<>(4);
        for (String group : all.subList(0, 4)) {
            first.add(Integer.toHexString(Integer.parseInt(group.toLowerCase(Locale.ROOT), 16)));
        }
        return String.join(":", first) + "::/64";
    }

    /** One side of "::", split on ":" keeping empty parts, as JavaScript's split does. */
    private static List<String> side(String half) {
        return half.isEmpty() ? List.of() : Arrays.asList(half.split(":", -1));
    }
}
