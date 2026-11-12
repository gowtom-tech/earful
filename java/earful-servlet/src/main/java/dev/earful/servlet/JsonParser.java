package dev.earful.servlet;

import java.util.LinkedHashMap;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * A strict JSON reader for objects with string keys and string/number/boolean/null/array values.
 * Returns the first top-level object as a LinkedHashMap so insertion order is preserved. Strings
 * support all JSON escapes including unicode escapes and surrogate pairs. Arrays and objects are
 * skipped/parsed as placeholders.
 */
final class JsonParser {

    private JsonParser() {}

    /**
     * Parse a JSON string into a LinkedHashMap. Returns null when the input is not a JSON object or
     * is unparsable.
     */
    public static @Nullable Map<String, @Nullable String> parseStringObject(byte[] input) {
        return parseStringObject(new String(input, java.nio.charset.StandardCharsets.UTF_8));
    }

    // because: null is how this reader says "not a JSON object", distinct from an empty object {}.
    @SuppressWarnings("PMD.ReturnEmptyCollectionRatherThanNull")
    public static @Nullable Map<String, @Nullable String> parseStringObject(String input) {
        try {
            return new Reader(input).readTopStringObject();
        } catch (NumberFormatException | IndexOutOfBoundsException e) {
            // A malformed number or escape: not JSON. Anything else is a bug and propagates (500).
            return null;
        }
    }

    // because: each read returns null for "not valid here", the parser's protocol throughout.
    @SuppressWarnings("PMD.ReturnEmptyCollectionRatherThanNull")
    private static final class Reader {
        private final String s;
        private int pos;

        Reader(String s) {
            this.s = s;
        }

        private char ch() {
            return pos < s.length() ? s.charAt(pos) : 0;
        }

        private char next() {
            return pos < s.length() ? s.charAt(pos++) : 0;
        }

        private void skipWs() {
            while (pos < s.length()) {
                char c = s.charAt(pos);
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') pos++;
                else break;
            }
        }

        @Nullable Map<String, @Nullable String> readTopStringObject() {
            skipWs();
            if (pos >= s.length() || ch() != '{') return null;
            Map<String, @Nullable String> obj = readStringObject();
            if (obj == null) return null;
            skipWs();
            if (pos >= s.length() || ch() != '}') return null;
            next();
            skipWs();
            if (pos < s.length()) return null; // trailing content
            return obj;
        }

        @Nullable Map<String, @Nullable String> readStringObject() {
            next(); // consume '{'
            Map<String, @Nullable String> obj = new LinkedHashMap<>();
            skipWs();
            if (ch() == '}') return obj;
            while (true) {
                String key = readString();
                if (key == null) return null;
                skipWs();
                if (next() != ':') return null;
                skipWs();
                String val = readStringValue();
                obj.put(key, val);
                skipWs();
                char c = ch();
                if (c == '}') return obj;
                if (c != ',') return null;
                next();
            }
        }

        @Nullable String readStringValue() {
            skipWs();
            if (pos >= s.length()) return null;
            char c = ch();
            if (c == '"') return readString();
            if (c == '{') {
                skipObject();
                return null;
            }
            if (c == '[') {
                skipArray();
                return null;
            }
            if (c == 't' || c == 'f') return readBoolean();
            if (c == 'n') return readNull();
            if (c == '-' || (c >= '0' && c <= '9')) return readNumber();
            return null;
        }

        private void skipObject() {
            next(); // consume '{'
            skipWs();
            if (ch() == '}') {
                next();
                return;
            }
            while (true) {
                if (ch() != '"') return;
                next();
                readStringUntilQuote();
                if (pos >= s.length()) return;
                skipWs();
                if (next() != ':') return;
                readTopValue();
                skipWs();
                if (ch() == '}') {
                    next();
                    return;
                }
                if (ch() != ',') return;
                next();
            }
        }

        private void readStringUntilQuote() {
            while (pos < s.length()) {
                char c = next();
                if (c == '"') break;
                if (c == '\\') next();
            }
        }

        private void skipArray() {
            next(); // consume '['
            int depth = 1;
            boolean inStr = false;
            boolean esc = false;
            while (pos < s.length() && depth > 0) {
                char c = next();
                if (esc) {
                    esc = false;
                    continue;
                }
                if (c == '\\') {
                    esc = true;
                } else if (c == '"') {
                    inStr = !inStr;
                } else if (!inStr) {
                    if (c == '[') depth++;
                    else if (c == ']') depth--;
                }
            }
        }

        @Nullable String readString() {
            if (next() != '"') return null;
            StringBuilder sb = new StringBuilder();
            while (pos < s.length()) {
                char c = next();
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    if (!readEscape(sb)) return null;
                } else {
                    sb.append(c);
                }
            }
            return null;
        }

        private boolean readEscape(StringBuilder sb) {
            if (pos >= s.length()) return false;
            char esc = next();
            char ch = escapeChar(esc);
            if (ch == 0 && esc != 'u') return false;
            if (esc == 'u') return readUnicodeEscape(sb);
            sb.append(ch);
            return true;
        }

        private char escapeChar(char esc) {
            return switch (esc) {
                case '"' -> '"';
                case '\\' -> '\\';
                case '/' -> '/';
                case 'b' -> '\b';
                case 'f' -> '\f';
                case 'n' -> '\n';
                case 'r' -> '\r';
                case 't' -> '\t';
                default -> 0;
            };
        }

        private boolean readUnicodeEscape(StringBuilder sb) {
            int cp = readHexCodePoint();
            if (cp < 0) return false;
            cp = handleSurrogate(cp);
            if (cp < 0) return false;
            if (cp <= 0xFFFF) sb.append((char) cp);
            else sb.append(Character.toChars(cp));
            return true;
        }

        /** Read 4 hex digits as a code point; returns -1 on error. */
        private int readHexCodePoint() {
            String hex = s.substring(pos, Math.min(pos + 4, s.length()));
            if (hex.length() < 4) return -1;
            pos += 4;
            try {
                return Integer.parseUnsignedInt(hex, 16);
            } catch (NumberFormatException e) {
                return -1;
            }
        }

        /** Resolve surrogate pairs and validate the code point. Returns -1 on error. */
        private int handleSurrogate(int cp) {
            if (cp >= 0xDC00 && cp <= 0xDFFF) return -1;
            if (cp >= 0xD800 && cp <= 0xDBFF) {
                int resolved = parseHighSurrogate(cp);
                if (resolved >= 0) return resolved;
            }
            if (cp > 0x10FFFF) return -1;
            return cp;
        }

        /** Parse a high surrogate and its matching low surrogate. Returns -1 on error. */
        private int parseHighSurrogate(int high) {
            if (pos + 1 >= s.length() || s.charAt(pos) != '\\' || s.charAt(pos + 1) != 'u') {
                return -1;
            }
            pos += 2;
            int low = readHexCodePoint();
            if (low < 0 || low < 0xDC00 || low > 0xDFFF) return -1;
            return 0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00);
        }

        String readNumber() {
            int start = pos;
            if (ch() == '-') next();
            if (!readIntegerPart()) return "0";
            if (pos < s.length() && ch() == '.') {
                next();
                if (!readDigits()) return "0";
            }
            if (pos < s.length() && isExponent(ch())) {
                next();
                if (pos < s.length() && (ch() == '+' || ch() == '-')) next();
                if (!readDigits()) return "0";
            }
            return s.substring(start, pos);
        }

        private boolean readIntegerPart() {
            if (ch() == '0') {
                next();
                return true;
            }
            return isDigit(ch()) && readDigits();
        }

        private boolean readDigits() {
            while (pos < s.length() && isDigit(ch())) next();
            return pos > 0;
        }

        private boolean isDigit(char c) {
            return c >= '0' && c <= '9';
        }

        private boolean isExponent(char c) {
            return c == 'e' || c == 'E';
        }

        String readBoolean() {
            if (s.startsWith("true", pos)) {
                pos += 4;
                return "true";
            }
            if (s.startsWith("false", pos)) {
                pos += 5;
                return "false";
            }
            return "false";
        }

        @Nullable String readNull() {
            if (s.startsWith("null", pos)) {
                pos += 4;
                return null;
            }
            return null;
        }

        private void readTopValue() {
            skipWs();
            if (pos >= s.length()) return;
            char c = ch();
            if (c == '"') readString();
            else if (c == '{') skipObject();
            else if (c == '[') skipArray();
            else if (c == 't' || c == 'f') readBoolean();
            else if (c == 'n') readNull();
            else if (c == '-' || isDigit(c)) readNumber();
        }
    }
}
