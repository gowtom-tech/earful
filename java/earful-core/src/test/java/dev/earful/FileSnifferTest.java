package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.HexFormat;
import java.util.Optional;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

/** docs/contract.md, "Files": the kind comes only from the leading bytes. */
class FileSnifferTest {
    @ParameterizedTest
    @CsvSource({
        "89504e470d0a1a0a0000, PNG",
        "ffd8ffe0, JPEG",
        "ffd8ff, JPEG",
        "474946383761, GIF",
        "474946383961, GIF",
        "524946460000000057454250, WEBP",
        "1a45dfa3000000007765626d, WEBM",
        "000000186674797069736f6d00000000, MP4",
        "00000018667479706d70343200000000, MP4",
        "00000018667479704d34412000000000, ",
        "00000018667479706865696300000000, ",
        "00000018667479706176696600000000, ",
        "1a45dfa3000000006d6174726f736b61, ",
        "3c737667, ",
        "255044462d, ",
        "524946460000000057415645, ",
        "4749463839, ",
        "89504e470d0a1a, ",
        "ffd8, ",
        "'', ",
    })
    void decides_by_the_leading_bytes(String hex, String expected) {
        byte[] bytes = HexFormat.of().parseHex(hex == null ? "" : hex);
        Optional<FileKind> kind = FileSniffer.sniff(bytes);
        assertThat(kind)
                .isEqualTo(
                        expected == null
                                ? Optional.empty()
                                : Optional.of(FileKind.valueOf(expected)));
    }

    @ParameterizedTest
    @CsvSource({
        "isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "'qt  '", "'M4V '", "dash",
        "3gp4", "3gp5", "MSNV"
    })
    void accepts_every_listed_mp4_brand(String brand) {
        byte[] bytes = new byte[16];
        bytes[3] = 16;
        System.arraycopy(
                "ftyp".getBytes(java.nio.charset.StandardCharsets.US_ASCII), 0, bytes, 4, 4);
        System.arraycopy(
                brand.getBytes(java.nio.charset.StandardCharsets.US_ASCII), 0, bytes, 8, 4);
        assertThat(FileSniffer.sniff(bytes)).contains(FileKind.MP4);
    }

    @org.junit.jupiter.api.Test
    void finds_webm_anywhere_in_the_first_64_bytes_and_not_after() {
        byte[] within = new byte[64];
        byte[] after = new byte[80];
        for (byte[] b : new byte[][] {within, after}) {
            b[0] = 0x1a;
            b[1] = 0x45;
            b[2] = (byte) 0xdf;
            b[3] = (byte) 0xa3;
        }
        System.arraycopy(
                "webm".getBytes(java.nio.charset.StandardCharsets.US_ASCII), 0, within, 60, 4);
        System.arraycopy(
                "webm".getBytes(java.nio.charset.StandardCharsets.US_ASCII), 0, after, 61, 4);
        assertThat(FileSniffer.sniff(within)).contains(FileKind.WEBM);
        assertThat(FileSniffer.sniff(after)).isEmpty();
    }
}
