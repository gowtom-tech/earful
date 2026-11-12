package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;

import java.io.ByteArrayOutputStream;
import java.lang.management.ManagementFactory;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;

/**
 * The structural sanitizer on videos (MP4, WebM) against the contract's golden files
 * (contract/sanitize) and the targeted cases the .NET tests hold it to: deep nesting, sample-count
 * amplification and overflow.
 */
class VideoSanitizerTest {
    static Stream<Arguments> goldenCases() {
        return GoldenCases.of(FileKind.MP4, FileKind.WEBM);
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("goldenCases")
    void matches_the_golden_file(
            String name,
            String kind,
            String expect,
            boolean skipDimensionLimits,
            boolean allowMetadataTracks) {
        byte[] input = Contract.bytes("sanitize/cases/" + name + ".input");
        assertThat(FileSniffer.sniff(input)).contains(Contract.kind(kind));
        SanitizeOutcome outcome =
                StructuralSanitizer.sanitize(
                        Contract.kind(kind),
                        input,
                        FeedbackLimits.DEFAULT,
                        skipDimensionLimits,
                        allowMetadataTracks);
        if (expect.equals("ok")) {
            assertThat(outcome.error()).isNull();
            String golden =
                    HexFormat.of().formatHex(Contract.bytes("sanitize/cases/" + name + ".output"));
            assertThat(HexFormat.of().formatHex(outcome.bytes())).isEqualTo(golden);
            SanitizeOutcome again =
                    StructuralSanitizer.sanitize(
                            Contract.kind(kind),
                            outcome.bytes(),
                            FeedbackLimits.DEFAULT,
                            skipDimensionLimits,
                            allowMetadataTracks);
            assertThat(HexFormat.of().formatHex(again.bytes()))
                    .as("sanitizing twice changes nothing")
                    .isEqualTo(golden);
        } else {
            assertThat(outcome.error()).isEqualTo(expect);
            assertThat(outcome.bytes()).isNull();
        }
    }

    private static SanitizeOutcome sanitize(FileKind kind, String caseName, FeedbackLimits limits) {
        return StructuralSanitizer.sanitize(
                kind,
                Contract.bytes("sanitize/cases/" + caseName + ".input"),
                limits,
                false,
                false);
    }

    @Test
    void reports_sizes() {
        SanitizeOutcome mp4 = sanitize(FileKind.MP4, "mp4-location", FeedbackLimits.DEFAULT);
        assertThat(List.of(mp4.width(), mp4.height(), mp4.frames())).containsExactly(1920, 1080, 1);
        SanitizeOutcome webm = sanitize(FileKind.WEBM, "webm-tags", FeedbackLimits.DEFAULT);
        assertThat(List.of(webm.width(), webm.height())).containsExactly(640, 480);
    }

    /**
     * ftyp + moov holding {@code depth} nested empty trak boxes: the review's stack-overflow file.
     */
    private static byte[] deeplyNested(int depth) {
        int total = 8 + depth * 8;
        ByteBuffer out = ByteBuffer.allocate(20 + total);
        out.put(new byte[] {0, 0, 0, 20})
                .put(ascii("ftypisom"))
                .put(new byte[4])
                .put(ascii("isom"));
        out.putInt(total).put(ascii("moov"));
        for (int i = 0; i < depth; i++) {
            out.putInt(total - 8 - i * 8).put(ascii("trak"));
        }
        return out.array();
    }

    @ParameterizedTest
    @ValueSource(ints = {17, 1000, 100_000})
    void refuses_deep_nesting_as_malformed_without_exhausting_the_stack(int depth)
            throws InterruptedException {
        // On a 128 KiB stack, far smaller than any thread's default: the walk is bounded, not just
        // lucky.
        AtomicReference<SanitizeOutcome> outcome = new AtomicReference<>();
        Thread thread =
                new Thread(
                        null,
                        () ->
                                outcome.set(
                                        StructuralSanitizer.sanitize(
                                                FileKind.MP4,
                                                deeplyNested(depth),
                                                FeedbackLimits.DEFAULT,
                                                false,
                                                false)),
                        "deep",
                        128 * 1024);
        thread.start();
        thread.join();
        assertThat(outcome.get()).isNotNull();
        assertThat(outcome.get().error()).isEqualTo(MessageKeys.FILE_MALFORMED);
    }

    @Test
    void reads_an_eight_byte_pixel_width_as_unsigned() {
        byte[] input = Contract.bytes("sanitize/cases/webm-pixelwidth-8-bytes.input");
        assertThat(
                        StructuralSanitizer.sanitize(
                                        FileKind.WEBM, input, FeedbackLimits.DEFAULT, false, false)
                                .error())
                .isEqualTo(MessageKeys.FILE_DIMENSIONS_TOO_LARGE);
        assertThat(
                        StructuralSanitizer.sanitize(
                                        FileKind.WEBM, input, FeedbackLimits.DEFAULT, true, false)
                                .width())
                .isPositive();
    }

    private static byte[] ascii(String s) {
        return s.getBytes(StandardCharsets.US_ASCII);
    }

    private static byte[] u32(long v) {
        return ByteBuffer.allocate(4).putInt((int) v).array();
    }

    private static byte[] concat(byte[]... parts) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] p : parts) {
            out.writeBytes(p);
        }
        return out.toByteArray();
    }

    private static byte[] box(String type, byte[]... parts) {
        byte[] body = concat(parts);
        return concat(u32(body.length + 8L), ascii(type), body);
    }

    private static byte[] full(String type, byte[]... parts) {
        byte[][] withVersion = new byte[parts.length + 1][];
        withVersion[0] = new byte[4];
        System.arraycopy(parts, 0, withVersion, 1, parts.length);
        return box(type, withVersion);
    }

    /** avcC: baseline, NAL lengths of one byte, libx264's 64 x 48 SPS and its PPS. */
    private static final byte[] AVC_C =
            box(
                    "avcC",
                    new byte[] {1, 0x42, (byte) 0xc0, 0x0a, (byte) 0xfc, (byte) 0xe1, 0, 23},
                    new byte[] {
                        0x67,
                        0x42,
                        (byte) 0xc0,
                        0x0a,
                        (byte) 0xd9,
                        0x04,
                        0x7b,
                        0x01,
                        0x10,
                        0,
                        0,
                        3,
                        0,
                        0x10,
                        0,
                        0,
                        3,
                        1,
                        0x40,
                        (byte) 0xf1,
                        0x22,
                        0x64,
                        (byte) 0x80
                    },
                    new byte[] {1, 0, 5, 0x68, (byte) 0xcb, (byte) 0x83, (byte) 0xcb, 0x20});

    private static byte[] track(String handler, byte[] entry, int count, int offset) {
        return track(handler, entry, count, 1, offset);
    }

    private static byte[] track(String handler, byte[] entry, int count, int size, int offset) {
        return box(
                "trak",
                full("tkhd", new byte[72], u32(640L << 16), u32(480L << 16)),
                box(
                        "mdia",
                        full("hdlr", new byte[4], ascii(handler), new byte[12]),
                        box(
                                "minf",
                                box(
                                        "stbl",
                                        full("stsd", u32(1), entry),
                                        full("stsz", u32(size), u32(count)),
                                        full("stsc", u32(1), u32(1), u32(count), u32(1)),
                                        full("stco", u32(1), u32(offset))))));
    }

    /**
     * The review's amplification file: {@code tracks} video tracks, each one chunk of {@code
     * samples} fixed-size one-byte samples at the start of an mdat of as many bytes, plus a GPS
     * track (so zeroing runs) whose one sample is the mdat's last byte.
     */
    static byte[] amplified(int tracks, int samples) {
        byte[] avc1 =
                box(
                        "avc1",
                        new byte[6],
                        new byte[] {0, 1},
                        new byte[16],
                        new byte[] {2, (byte) 128, 1, (byte) 224},
                        new byte[50],
                        AVC_C);
        byte[] gpmd = box("gpmd", new byte[6], new byte[] {0, 1});
        byte[] ftyp = box("ftyp", ascii("isom"), u32(0), ascii("isom"));
        java.util.function.IntFunction<byte[]> moov =
                dataStart -> {
                    byte[][] parts = new byte[tracks + 1][];
                    for (int i = 0; i < tracks; i++) {
                        parts[i] = track("vide", avc1, samples, 2, dataStart);
                    }
                    parts[tracks] = track("meta", gpmd, 1, dataStart + 2 * samples - 1);
                    return box("moov", parts);
                };
        int dataStart = ftyp.length + moov.apply(0).length + 8;
        byte[] head = concat(ftyp, moov.apply(dataStart), u32(2L * samples + 8), ascii("mdat"));
        byte[] out = new byte[head.length + 2 * samples];
        for (int at = head.length; at < out.length; at += 2) {
            out[at] = 1;
            out[at + 1] = 9;
        }
        System.arraycopy(head, 0, out, 0, head.length);
        return out;
    }

    /**
     * The review's CPU file: 60 000 empty top-level mdat boxes and a track listing 900 000 chunk
     * offsets. Deciding which mdat boxes hold samples rebuilt the sorted offsets for every one of
     * them (69 s); sorted once, it takes well under a second.
     */
    @Test
    void many_mdat_boxes_and_offsets_take_linear_time() {
        int mdats = 60_000;
        int offsets = 900_000;
        byte[] ftyp = box("ftyp", ascii("isom"), u32(0), ascii("isom"));
        int dataStart = ftyp.length + 8;
        byte[] avc1 =
                box(
                        "avc1",
                        new byte[6],
                        new byte[] {0, 1},
                        new byte[16],
                        new byte[] {0, 64, 0, 64},
                        new byte[50],
                        AVC_C);
        ByteBuffer stco = ByteBuffer.allocate(4 + 4 * offsets).putInt(offsets);
        for (int i = 0; i < offsets; i++) {
            stco.putInt(dataStart);
        }
        byte[] bulk =
                box(
                        "trak",
                        full("tkhd", new byte[80]),
                        box(
                                "mdia",
                                full("hdlr", new byte[4], ascii("soun"), new byte[12]),
                                box("minf", box("stbl", full("stco", stco.array())))));
        byte[] input =
                concat(
                        ftyp,
                        box("mdat", new byte[16]),
                        concat(
                                java.util.Collections.nCopies(mdats, box("mdat"))
                                        .toArray(new byte[0][])),
                        box("moov", track("vide", avc1, 16, dataStart), bulk));
        SanitizeOutcome outcome =
                assertTimeoutPreemptively(
                        java.time.Duration.ofSeconds(10),
                        () ->
                                StructuralSanitizer.sanitize(
                                        FileKind.MP4, input, FeedbackLimits.DEFAULT, false, false));
        assertThat(outcome.error()).isNull();
    }

    @ParameterizedTest
    @CsvSource({
        "8, 8000000, file.malformed",
        "10, 1000000, file.malformed",
        "1, 1000000, file.malformed",
        "1, 900000, file.metadataTrack",
        "100, 9000, file.metadataTrack",
    })
    void declared_sample_counts_never_drive_memory_or_time(int tracks, int samples, String error) {
        byte[] bytes = amplified(tracks, samples);
        com.sun.management.ThreadMXBean threads =
                (com.sun.management.ThreadMXBean) ManagementFactory.getThreadMXBean();
        long before = threads.getCurrentThreadAllocatedBytes();
        long start = System.nanoTime();
        SanitizeOutcome outcome =
                StructuralSanitizer.sanitize(
                        FileKind.MP4, bytes, FeedbackLimits.DEFAULT, false, false);
        long elapsedMs = (System.nanoTime() - start) / 1_000_000;
        long allocated = threads.getCurrentThreadAllocatedBytes() - before;
        assertThat(outcome.error()).isEqualTo(error);
        assertThat(elapsedMs).as("milliseconds").isLessThan(1000);
        // A copy of the file, at most, plus small change: nothing per declared sample.
        assertThat(allocated)
                .as("bytes allocated for a %d-byte file", bytes.length)
                .isLessThan(2L * bytes.length + 1024 * 1024);
    }

    /**
     * overflowingSampleTable() in packages/test-support/src/corpus.ts: a video track declaring 2^32
     * - 1 samples of 2^32 - 1 bytes, and a GPS sample over its first bytes.
     */
    private static final String OVERFLOWING_SAMPLE_TABLE =
            "AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAw5tb292AAAAbG12aGQAAAAACRAXHiUsMzpBSE9WXWRrcnmAh46VnKOqsbi/xs3U2+Lp8PcDChEYHyYtNDtCSVBXXmVsc3qBiI+WnaSrsrnAx87V3OPq8fgECxIZICcuNTxDSlFYX2ZtdHuCiZCXnqWsAAABbnRyYWsAAABcdGtoZAAAAAABCA8WHSQrMjlAR05VXGNqcXh/hgAAAAAAAAAAAAAAAAAAAAADChEYHyYtNDtCSVBXXmVsc3qBiI+WnaSrsrnAx87V3OPq8fgCgAAAAWgAAAAAAQptZGlhAAAAIG1kaGQAAAAABAsSGSAnLjU8Q0pRWF9mbXR7gokAAAAoaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAEhhbmRsZXIAAAAAum1pbmYAAACyc3RibAAAAGZzdHNkAAAAAAAAAAEAAABWYXZjMQAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAKAAWgASAAAAEgAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABj//wAAABxzdHNjAAAAAAAAAAEAAAAB/////wAAAAEAAAAUc3RzegAAAAD//////////wAAABRzdGNvAAAAAAAAAAEAAAMyAAABLHRyYWsAAABcdGtoZAAAAAABCA8WHSQrMjlAR05VXGNqcXh/hgAAAAAAAAAAAAAAAAAAAAADChEYHyYtNDtCSVBXXmVsc3qBiI+WnaSrsrnAx87V3OPq8fgAAAAAAAAAAAAAAMhtZGlhAAAAIG1kaGQAAAAABAsSGSAnLjU8Q0pRWF9mbXR7gokAAAAoaGRscgAAAAAAAAAAbWV0YQAAAAAAAAAAAAAAAEhhbmRsZXIAAAAAeG1pbmYAAABwc3RibAAAACBzdHNkAAAAAAAAAAEAAAAQZ3BtZAAAAAAAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAABAAAAAQAAABhzdHN6AAAAAAAAAAAAAAABAAAACAAAABRzdGNvAAAAAAAAAAEAAAMyAAAASG1kYXQIDxYdJCsyOUBHTlVcY2pxeH+GjZSboqmwt77FzNPa4ejv9gIJEBceJSwzOkFIT1ZdZGtyeYCHjpWco6qxuL/G";

    @Test
    void
            with_max_video_samples_raised_a_size_times_count_past_2_to_the_64_is_refused_not_wrapped() {
        FeedbackLimits limits =
                FeedbackLimits.DEFAULT.toBuilder().maxVideoSamples(1L << 40).build();
        byte[] input = Base64.getDecoder().decode(OVERFLOWING_SAMPLE_TABLE);
        assertThat(StructuralSanitizer.sanitize(FileKind.MP4, input, limits, false, false).error())
                .isEqualTo(MessageKeys.FILE_MALFORMED);
    }
}
