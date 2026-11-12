package dev.earful;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Reads JSON into the values {@link ReportEvents} writes: objects as insertion-ordered maps, arrays
 * as lists, strings, booleans, null, and numbers as {@link RawNumber} (their text as written, so a
 * rewrite keeps it). Only for events, which Earful wrote itself; earful-core takes no JSON library
 * as a dependency (AGENTS.md), and this is the one place core reads JSON.
 */
final class EventJsonReader {
    /** A JSON number, kept as its text. */
    record RawNumber(String text) {}

    private final String json;
    private int pos;

    private EventJsonReader(String json) {
        this.json = json;
    }

    /**
     * The value {@code json} holds.
     *
     * @throws IllegalArgumentException when it is not one well-formed JSON value
     */
    static @Nullable Object parse(String json) {
        EventJsonReader reader = new EventJsonReader(json);
        Object value = reader.value();
        reader.skipWhitespace();
        if (reader.pos != json.length()) {
            throw reader.error("end of input");
        }
        return value;
    }

    private @Nullable Object value() {
        skipWhitespace();
        char c = peek();
        return switch (c) {
            case '{' -> object();
            case '[' -> array();
            case '"' -> string();
            case 't' -> literal("true", true);
            case 'f' -> literal("false", false);
            case 'n' -> literal("null", null);
            default -> number();
        };
    }

    private Map<String, @Nullable Object> object() {
        Map<String, @Nullable Object> members = new LinkedHashMap<>();
        pos++;
        if (consumeIf('}')) {
            return members;
        }
        do {
            skipWhitespace();
            String key = string();
            expect(':');
            members.put(key, value());
        } while (consumeIf(','));
        expect('}');
        return members;
    }

    private List<@Nullable Object> array() {
        List<@Nullable Object> items = new ArrayList<>();
        pos++;
        if (consumeIf(']')) {
            return items;
        }
        do {
            items.add(value());
        } while (consumeIf(','));
        expect(']');
        return items;
    }

    private String string() {
        if (peek() != '"') {
            throw error("a string");
        }
        pos++;
        StringBuilder out = new StringBuilder();
        while (true) {
            char c = next();
            if (c == '"') {
                return out.toString();
            }
            if (c < 0x20) {
                throw error("no control character in a string");
            }
            out.append(c == '\\' ? escape() : c);
        }
    }

    private char escape() {
        char c = next();
        return switch (c) {
            case '"', '\\', '/' -> c;
            case 'b' -> '\b';
            case 'f' -> '\f';
            case 'n' -> '\n';
            case 'r' -> '\r';
            case 't' -> '\t';
            case 'u' -> unicode();
            default -> throw error("an escape");
        };
    }

    private char unicode() {
        if (pos + 4 > json.length()) {
            throw error("four hex digits");
        }
        String hex = json.substring(pos, pos + 4);
        if (!hex.chars().allMatch(h -> Character.digit(h, 16) >= 0)) {
            throw error("four hex digits");
        }
        pos += 4;
        return (char) Integer.parseInt(hex, 16);
    }

    private @Nullable Object literal(String word, @Nullable Object value) {
        if (!json.startsWith(word, pos)) {
            throw error(word);
        }
        pos += word.length();
        return value;
    }

    private RawNumber number() {
        int start = pos;
        while (pos < json.length() && "+-0123456789.eE".indexOf(json.charAt(pos)) >= 0) {
            pos++;
        }
        String text = json.substring(start, pos);
        if (!text.matches("-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?")) {
            throw error("a value");
        }
        return new RawNumber(text);
    }

    private void skipWhitespace() {
        while (pos < json.length() && " \t\n\r".indexOf(json.charAt(pos)) >= 0) {
            pos++;
        }
    }

    private boolean consumeIf(char c) {
        skipWhitespace();
        if (pos < json.length() && json.charAt(pos) == c) {
            pos++;
            return true;
        }
        return false;
    }

    private void expect(char c) {
        if (!consumeIf(c)) {
            throw error("'" + c + "'");
        }
    }

    private char peek() {
        if (pos >= json.length()) {
            throw error("a value");
        }
        return json.charAt(pos);
    }

    private char next() {
        char c = peek();
        pos++;
        return c;
    }

    private IllegalArgumentException error(String expected) {
        return new IllegalArgumentException(
                "Not an event's JSON: expected " + expected + " at offset " + pos);
    }
}
