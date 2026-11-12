package dev.earful.servlet;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * Strict JSON (RFC 8259) for the servlets' small request and response bodies, so the module needs
 * no JSON library and cannot clash with the application's Jackson version. {@link #parse} gives
 * {@code Map<String, Object>} (insertion order, the last of duplicate keys wins), {@code
 * List<Object>}, {@code String}, {@link Num}, {@code Boolean} and {@link #NULL}; {@link #write}
 * writes the same kinds, plus any {@link Number} and Java {@code null}.
 */
final class Json {
    /** JSON {@code null} inside a parsed value. */
    enum Null {
        NULL
    }

    /** JSON {@code null} inside a parsed value. */
    static final Null NULL = Null.NULL;

    /**
     * A JSON number, as its text. Never converted: the servlets use no numbers, and converting a
     * number of a million digits (BigDecimal) takes the CPU minutes.
     *
     * @param text the number exactly as written, e.g. {@code -2.5e3}
     */
    record Num(String text) {}

    /**
     * Deeper nesting than any real body; bounds the recursion so input cannot exhaust the stack.
     */
    static final int MAX_DEPTH = 32;

    private Json() {}

    /** The value of {@code text}, or empty when it is not exactly one JSON value. */
    static Optional<Object> parse(String text) {
        try {
            Reader reader = new Reader(text);
            Object value = reader.value(0);
            reader.whitespace();
            return reader.atEnd() ? Optional.of(value) : Optional.empty();
        } catch (Malformed e) {
            return Optional.empty();
        }
    }

    /** {@code value} as JSON. */
    static String write(@Nullable Object value) {
        StringBuilder out = new StringBuilder();
        write(out, value);
        return out.toString();
    }

    /** Appends {@code value} as JSON. */
    static void write(StringBuilder out, @Nullable Object value) {
        if (value == null || value == NULL) {
            out.append("null");
        } else if (value instanceof String s) {
            string(out, s);
        } else if (value instanceof Boolean || value instanceof Number) {
            out.append(value);
        } else if (value instanceof Num number) {
            out.append(number.text());
        } else if (value instanceof Map<?, ?> map) {
            object(out, map);
        } else if (value instanceof List<?> list) {
            array(out, list);
        } else {
            throw new IllegalArgumentException("Not a JSON value: " + value.getClass().getName());
        }
    }

    private static void object(StringBuilder out, Map<?, ?> map) {
        out.append('{');
        String separator = "";
        for (Map.Entry<?, ?> entry : map.entrySet()) {
            out.append(separator);
            string(out, String.valueOf(entry.getKey()));
            out.append(':');
            write(out, entry.getValue());
            separator = ",";
        }
        out.append('}');
    }

    private static void array(StringBuilder out, List<?> list) {
        out.append('[');
        String separator = "";
        for (Object item : list) {
            out.append(separator);
            write(out, item);
            separator = ",";
        }
        out.append(']');
    }

    /**
     * A JSON string: quotes, backslashes and control characters escaped, and U+2028/U+2029 too, so
     * the output is also safe inside a script.
     */
    static void string(StringBuilder out, String s) {
        out.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> out.append("\\\"");
                case '\\' -> out.append("\\\\");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                case '\t' -> out.append("\\t");
                default -> {
                    if (c < 0x20 || c == ' ' || c == ' ') {
                        out.append(String.format("\\u%04x", (int) c));
                    } else {
                        out.append(c);
                    }
                }
            }
        }
        out.append('"');
    }

    /** Thrown inside the reader on the first thing that is not JSON. */
    private static final class Malformed extends Exception {
        private static final long serialVersionUID = 1L;

        Malformed() {
            super(null, null, false, false);
        }
    }

    private static final class Reader {
        private final String s;
        private int pos;

        Reader(String s) {
            this.s = s;
        }

        boolean atEnd() {
            return pos == s.length();
        }

        void whitespace() {
            while (pos < s.length() && " \t\r\n".indexOf(s.charAt(pos)) >= 0) {
                pos++;
            }
        }

        private char peek() throws Malformed {
            if (pos >= s.length()) {
                throw new Malformed();
            }
            return s.charAt(pos);
        }

        private void expect(char c) throws Malformed {
            if (peek() != c) {
                throw new Malformed();
            }
            pos++;
        }

        Object value(int depth) throws Malformed {
            if (depth > MAX_DEPTH) {
                throw new Malformed();
            }
            whitespace();
            char c = peek();
            return switch (c) {
                case '{' -> object(depth);
                case '[' -> array(depth);
                case '"' -> string();
                case 't' -> literal("true", true);
                case 'f' -> literal("false", false);
                case 'n' -> literal("null", NULL);
                default -> number();
            };
        }

        private Object literal(String word, Object value) throws Malformed {
            if (!s.startsWith(word, pos)) {
                throw new Malformed();
            }
            pos += word.length();
            return value;
        }

        private Map<String, Object> object(int depth) throws Malformed {
            expect('{');
            Map<String, Object> map = new LinkedHashMap<>();
            whitespace();
            if (peek() == '}') {
                pos++;
                return map;
            }
            do {
                whitespace();
                String key = string();
                whitespace();
                expect(':');
                map.put(key, value(depth + 1));
                whitespace();
            } while (comma());
            expect('}');
            return map;
        }

        private List<Object> array(int depth) throws Malformed {
            expect('[');
            List<Object> list = new ArrayList<>();
            whitespace();
            if (peek() == ']') {
                pos++;
                return list;
            }
            do {
                list.add(value(depth + 1));
                whitespace();
            } while (comma());
            expect(']');
            return list;
        }

        private boolean comma() throws Malformed {
            if (peek() == ',') {
                pos++;
                return true;
            }
            return false;
        }

        private String string() throws Malformed {
            expect('"');
            StringBuilder out = new StringBuilder();
            while (true) {
                char c = peek();
                pos++;
                if (c == '"') {
                    return out.toString();
                }
                if (c < 0x20) {
                    throw new Malformed();
                }
                if (c == '\\') {
                    escape(out);
                } else {
                    out.append(c);
                }
            }
        }

        private void escape(StringBuilder out) throws Malformed {
            char c = peek();
            pos++;
            switch (c) {
                case '"', '\\', '/' -> out.append(c);
                case 'b' -> out.append('\b');
                case 'f' -> out.append('\f');
                case 'n' -> out.append('\n');
                case 'r' -> out.append('\r');
                case 't' -> out.append('\t');
                case 'u' -> out.append(hex());
                default -> throw new Malformed();
            }
        }

        /**
         * Four hex digits as one UTF-16 unit. A lone surrogate is kept as it is, as JavaScript and
         * .NET read it; the code that uses the text decides what it accepts.
         */
        private char hex() throws Malformed {
            if (pos + 4 > s.length()) {
                throw new Malformed();
            }
            int value = 0;
            for (int i = 0; i < 4; i++) {
                int digit = Character.digit(s.charAt(pos++), 16);
                if (digit < 0) {
                    throw new Malformed();
                }
                value = value * 16 + digit;
            }
            return (char) value;
        }

        /** A number's syntax, checked in one pass over its text. */
        private Num number() throws Malformed {
            int start = pos;
            skip('-');
            if (!skip('0')) {
                digits();
            }
            if (skip('.')) {
                digits();
            }
            if (skip('e') || skip('E')) {
                if (!skip('+')) {
                    skip('-');
                }
                digits();
            }
            return new Num(s.substring(start, pos));
        }

        private boolean skip(char c) {
            if (pos < s.length() && s.charAt(pos) == c) {
                pos++;
                return true;
            }
            return false;
        }

        /** One or more digits. */
        private void digits() throws Malformed {
            int start = pos;
            while (pos < s.length() && s.charAt(pos) >= '0' && s.charAt(pos) <= '9') {
                pos++;
            }
            if (pos == start) {
                throw new Malformed();
            }
        }
    }
}
