package dev.earful;

import java.util.regex.Pattern;

/**
 * Visitor text by the contract's own rules (docs/contract.md, "Visitor text is cleaned..."), never
 * by Java's {@code strip()}, {@code isBlank()} or {@code \s}, which disagree with JavaScript and
 * .NET on several characters.
 */
final class VisitorText {
    /** Whitespace trimmed from both ends of every visitor field. */
    private static final String TRIM = "\u0009\n\u000b\u000c\r \u0085        " + "         　﻿";

    /** Control characters removed from the message; tab, line feed and carriage return stay. */
    private static final Pattern CONTROLS =
            Pattern.compile("[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f]");

    /** Characters a browser's path never holds: a page with one is stored as null. */
    private static final Pattern PAGE_REFUSED =
            Pattern.compile(
                    "[\\u0000-\\u001f\\u007f-\\u009f\\u200e\\u200f\\u2028-\\u202e\\u2066-\\u2069]");

    private VisitorText() {}

    /** {@code value} without the contract's whitespace at either end. */
    static String trimSpace(String value) {
        int start = 0;
        int end = value.length();
        while (start < end && TRIM.indexOf(value.charAt(start)) >= 0) {
            start++;
        }
        while (end > start && TRIM.indexOf(value.charAt(end - 1)) >= 0) {
            end--;
        }
        return value.substring(start, end);
    }

    /** Whether nothing is left once trimmed. */
    static boolean isBlank(String value) {
        return trimSpace(value).isEmpty();
    }

    /** {@code value} without the control characters the contract removes from a message. */
    static String stripControls(String value) {
        return CONTROLS.matcher(value).replaceAll("");
    }

    /** Whether a page holds a character no browser path does. */
    static boolean hasRefusedPageCharacter(String path) {
        return PAGE_REFUSED.matcher(path).find();
    }
}
