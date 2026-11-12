package dev.earful.servlet;

import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/**
 * The {@code ; key=value} parameters after a header's first value (RFC 9110 section 5.6.6), as
 * Content-Type and Content-Disposition carry them. Split on semicolons outside quotes, keys
 * compared exactly and without case (so {@code name} is never found inside {@code filename} or
 * {@code xname}), quoted values unescaped, the first of repeated keys kept.
 */
final class HeaderParameters {
    private HeaderParameters() {}

    /**
     * The parameters of {@code header}, keyed in lower case; the part before the first semicolon
     * (the media type or disposition) is skipped.
     *
     * @throws MalformedRequestException on an unterminated quote
     */
    static Map<String, String> of(String header) {
        Map<String, String> parameters = new LinkedHashMap<>();
        int start = nextSemicolon(header, 0) + 1;
        while (start <= header.length()) {
            int end = nextSemicolon(header, start);
            add(parameters, header.substring(start, end));
            start = end + 1;
        }
        return parameters;
    }

    /** The first header value, before any parameter: {@code form-data}, {@code multipart/...}. */
    static String value(String header) {
        return header.substring(0, nextSemicolon(header, 0)).trim();
    }

    /** The next semicolon outside quotes at or after {@code from}, or the length. */
    private static int nextSemicolon(String s, int from) {
        boolean quoted = false;
        for (int i = from; i < s.length(); i++) {
            char c = s.charAt(i);
            if (quoted && c == '\\') {
                i++;
            } else if (c == '"') {
                quoted = !quoted;
            } else if (!quoted && c == ';') {
                return i;
            }
        }
        if (quoted) {
            throw new MalformedRequestException("unterminated quote");
        }
        return s.length();
    }

    private static void add(Map<String, String> parameters, String parameter) {
        int eq = parameter.indexOf('=');
        if (eq < 0) {
            return;
        }
        String key = parameter.substring(0, eq).trim().toLowerCase(Locale.ROOT);
        parameters.putIfAbsent(key, unquote(parameter.substring(eq + 1).trim()));
    }

    /** A quoted-string's content with its backslash escapes undone; a token as it is. */
    private static String unquote(String value) {
        if (value.isEmpty() || value.charAt(0) != '"') {
            return value;
        }
        if (value.length() < 2 || value.charAt(value.length() - 1) != '"') {
            throw new MalformedRequestException("text after a quoted value");
        }
        StringBuilder out = new StringBuilder(value.length());
        for (int i = 1; i < value.length() - 1; i++) {
            char c = value.charAt(i);
            if (c == '\\' && i + 1 < value.length() - 1) {
                c = value.charAt(++i);
            }
            out.append(c);
        }
        return out.toString();
    }
}
