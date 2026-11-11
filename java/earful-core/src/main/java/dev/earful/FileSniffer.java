package dev.earful;

import java.util.Optional;
import java.util.Set;

/**
 * Decides a file's kind from its leading bytes only (docs/contract.md, "Files"). The declared
 * Content-Type and the file name are whatever the sender says, so neither is ever consulted.
 */
public final class FileSniffer {
    private static final byte[] PNG = {(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A};
    private static final byte[] JPEG = {(byte) 0xFF, (byte) 0xD8, (byte) 0xFF};
    private static final byte[] EBML = {0x1A, 0x45, (byte) 0xDF, (byte) 0xA3};

    /** ISO base media major brands that are video. HEIC/AVIF pictures and M4A audio are not. */
    private static final Set<String> VIDEO_BRANDS =
            Set.of(
                    "isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "qt  ", "M4V ",
                    "dash", "3gp4", "3gp5", "MSNV");

    private FileSniffer() {}

    /** The kind its leading bytes say, or empty when Earful does not accept it. */
    public static Optional<FileKind> sniff(byte[] bytes) {
        if (startsWith(bytes, PNG, 0)) {
            return Optional.of(FileKind.PNG);
        }
        if (startsWith(bytes, JPEG, 0)) {
            return Optional.of(FileKind.JPEG);
        }
        if (Binary.is(bytes, 0, "GIF87a") || Binary.is(bytes, 0, "GIF89a")) {
            return Optional.of(FileKind.GIF);
        }
        if (Binary.is(bytes, 0, "RIFF") && Binary.is(bytes, 8, "WEBP")) {
            return Optional.of(FileKind.WEBP);
        }
        // WebM is Matroska with DocType "webm"; plain Matroska (.mkv) is refused.
        if (startsWith(bytes, EBML, 0) && containsWithin(bytes, "webm", 64)) {
            return Optional.of(FileKind.WEBM);
        }
        if (Binary.is(bytes, 4, "ftyp")
                && bytes.length >= 12
                && VIDEO_BRANDS.contains(Binary.fourCc(bytes, 8))) {
            return Optional.of(FileKind.MP4);
        }
        return Optional.empty();
    }

    private static boolean startsWith(byte[] bytes, byte[] prefix, int at) {
        if (bytes.length < at + prefix.length) {
            return false;
        }
        for (int i = 0; i < prefix.length; i++) {
            if (bytes[at + i] != prefix[i]) {
                return false;
            }
        }
        return true;
    }

    private static boolean containsWithin(byte[] bytes, String needle, int within) {
        int end = Math.min(bytes.length, within) - needle.length();
        for (int i = 0; i <= end; i++) {
            if (Binary.is(bytes, i, needle)) {
                return true;
            }
        }
        return false;
    }
}
