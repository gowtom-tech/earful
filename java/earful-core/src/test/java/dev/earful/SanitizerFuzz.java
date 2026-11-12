package dev.earful;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.fail;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.BufferedReader;
import java.io.IOException;
import java.lang.management.ManagementFactory;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Optional;
import java.util.Random;
import java.util.Set;

/**
 * Mutation fuzzing of the structural sanitizer, as in the TypeScript and .NET fuzz tests: seeded
 * mutations of the golden files, each held to the sanitizer's properties (never throws, bounded
 * time and memory, output of the same kind, no larger than 64 bytes over the input, idempotent).
 * {@code EARFUL_FUZZ_SEED}, {@code EARFUL_FUZZ_RUNS} and {@code EARFUL_FUZZ_SECONDS} make a long
 * run; {@code EARFUL_FUZZ_DIFF} names a file the TypeScript fuzz test wrote, whose every result
 * Java must reproduce exactly.
 */
final class SanitizerFuzz {
    private static final int GROWTH_BOUND = 64;
    private static final long HANG_MS = 2000;
    private static final long[] EDGE = {
        0,
        1,
        2,
        3,
        7,
        8,
        9,
        16,
        0xFF,
        0x100,
        0xFFFF,
        0x10000,
        0x7FFFFFFFL,
        0x80000000L,
        0xFFFFFFF0L,
        0xFFFFFFFFL
    };
    private static final List<String> REFUSALS =
            List.of(
                    MessageKeys.FILE_MALFORMED,
                    MessageKeys.FILE_NO_VIDEO,
                    MessageKeys.FILE_METADATA_TRACK,
                    MessageKeys.FILE_DIMENSIONS_TOO_LARGE,
                    MessageKeys.FILE_TOO_MANY_FRAMES,
                    MessageKeys.FILE_ANIMATION_TOO_LARGE);

    private SanitizerFuzz() {}

    private static long env(String name, long fallback) {
        String value = System.getenv(name);
        return value == null ? fallback : Long.parseLong(value);
    }

    /** The golden inputs and outputs of one kind. */
    static List<byte[]> seeds(FileKind kind) {
        List<byte[]> seeds = new ArrayList<>();
        for (JsonNode c : Contract.json("sanitize/cases.json")) {
            if (Contract.kind(c.get("kind").asText()) != kind) {
                continue;
            }
            String name = c.get("name").asText();
            seeds.add(Contract.bytes("sanitize/cases/" + name + ".input"));
            if (Contract.exists("sanitize/cases/" + name + ".output")) {
                seeds.add(Contract.bytes("sanitize/cases/" + name + ".output"));
            }
        }
        return seeds;
    }

    /** Runs the mutations for each kind until the run count or the time box is reached. */
    static void run(FileKind... kinds) {
        long seed = env("EARFUL_FUZZ_SEED", 20261111);
        long runs = env("EARFUL_FUZZ_RUNS", 1500);
        long deadline =
                System.nanoTime() + env("EARFUL_FUZZ_SECONDS", 4) * 1_000_000_000L * kinds.length;
        Random random = new Random(seed);
        for (FileKind kind : kinds) {
            List<byte[]> seeds = seeds(kind);
            for (long i = 0; i < runs && System.nanoTime() < deadline; i++) {
                byte[] input = mutate(seeds.get(random.nextInt(seeds.size())), random);
                check(input, random.nextInt(8) == 0);
            }
        }
    }

    private static byte[] mutate(byte[] seed, Random random) {
        byte[] b = seed.clone();
        int count = 1 + random.nextInt(3);
        for (int m = 0; m < count && b.length > 0; m++) {
            int at = random.nextInt(b.length);
            switch (random.nextInt(6)) {
                case 0 -> b[at] ^= (byte) (1 << random.nextInt(8));
                case 1 -> {
                    if (at + 4 <= b.length) {
                        ByteOrder order =
                                random.nextBoolean()
                                        ? ByteOrder.BIG_ENDIAN
                                        : ByteOrder.LITTLE_ENDIAN;
                        ByteBuffer.wrap(b, at, 4)
                                .order(order)
                                .putInt((int) EDGE[random.nextInt(EDGE.length)]);
                    }
                }
                case 2 -> b = Arrays.copyOf(b, at);
                case 3 -> {
                    int len = 1 + random.nextInt(Math.min(64, b.length - at));
                    byte[] out = new byte[b.length + len];
                    System.arraycopy(b, 0, out, 0, at + len);
                    System.arraycopy(b, at, out, at + len, b.length - at);
                    b = out;
                }
                case 4 -> {
                    int len = 1 + random.nextInt(Math.min(64, b.length - at));
                    byte[] out = new byte[b.length - len];
                    System.arraycopy(b, 0, out, 0, at);
                    System.arraycopy(b, at + len, out, at, b.length - at - len);
                    b = out;
                }
                default -> {
                    byte[] noise = new byte[1 + random.nextInt(16)];
                    random.nextBytes(noise);
                    byte[] out = new byte[b.length + noise.length];
                    System.arraycopy(b, 0, out, 0, at);
                    System.arraycopy(noise, 0, out, at, noise.length);
                    System.arraycopy(b, at, out, at + noise.length, b.length - at);
                    b = out;
                }
            }
        }
        return b;
    }

    /** The sanitizer's properties on one input; fails with the input in base64. */
    static void check(byte[] input, boolean skipDimensionLimits) {
        Optional<FileKind> sniffed = FileSniffer.sniff(input);
        if (sniffed.isEmpty()) {
            return;
        }
        FileKind kind = sniffed.get();
        String where =
                kind + ": input (base64) " + Base64.getEncoder().encodeToString(input) + "\n";
        com.sun.management.ThreadMXBean threads =
                (com.sun.management.ThreadMXBean) ManagementFactory.getThreadMXBean();
        long before = threads.getCurrentThreadAllocatedBytes();
        long start = System.nanoTime();
        SanitizeOutcome outcome;
        try {
            outcome =
                    StructuralSanitizer.sanitize(
                            kind, input, FeedbackLimits.DEFAULT, skipDimensionLimits, false);
        } catch (RuntimeException | StackOverflowError e) {
            throw new AssertionError(where + "threw " + e, e);
        }
        long elapsed = (System.nanoTime() - start) / 1_000_000;
        long allocated = threads.getCurrentThreadAllocatedBytes() - before;
        long allocationBudget = 64L * input.length + 256 * 1024;
        // A stall of the machine is not the parser's fault, nor is loading a class the first time
        // an input reaches it: judge the fastest and leanest of three runs. An input that really
        // costs that much costs it every time.
        for (int retry = 0;
                retry < 2 && (elapsed >= HANG_MS || allocated >= allocationBudget);
                retry++) {
            long again = System.nanoTime();
            long againBytes = threads.getCurrentThreadAllocatedBytes();
            StructuralSanitizer.sanitize(
                    kind, input, FeedbackLimits.DEFAULT, skipDimensionLimits, false);
            allocated = Math.min(allocated, threads.getCurrentThreadAllocatedBytes() - againBytes);
            elapsed = Math.min(elapsed, (System.nanoTime() - again) / 1_000_000);
        }
        assertThat(elapsed).as(where + "milliseconds").isLessThan(HANG_MS);
        assertThat(allocated).as(where + "bytes allocated").isLessThan(allocationBudget);
        byte[] output = outcome.bytes();
        if (output == null) {
            assertThat(outcome.error()).as(where).isIn(REFUSALS);
            return;
        }
        assertThat(FileSniffer.sniff(output)).as(where + "output kind").contains(kind);
        assertThat(output.length)
                .as(where + "output size")
                .isLessThanOrEqualTo(input.length + GROWTH_BOUND);
        SanitizeOutcome again =
                StructuralSanitizer.sanitize(
                        kind, output, FeedbackLimits.DEFAULT, skipDimensionLimits, false);
        assertThat(again.error()).as(where + "sanitizing the output").isNull();
        assertThat(again.bytes()).as(where + "idempotent").isEqualTo(output);
    }

    /** Every line of EARFUL_FUZZ_DIFF of these kinds gives exactly the TypeScript result. */
    static void matchTypeScript(FileKind... kinds) throws IOException {
        String file = System.getenv("EARFUL_FUZZ_DIFF");
        if (file == null) {
            return; // the golden files are the parity check
        }
        Set<FileKind> wanted = Set.of(kinds);
        ObjectMapper json = new ObjectMapper();
        List<String> mismatches = new ArrayList<>();
        int checked = 0;
        try (BufferedReader lines =
                Files.newBufferedReader(Path.of(file), StandardCharsets.UTF_8)) {
            for (String line = lines.readLine(); line != null; line = lines.readLine()) {
                if (line.isEmpty()) {
                    continue;
                }
                JsonNode row = json.readTree(line);
                FileKind kind = Contract.kind(row.get("kind").asText());
                if (!wanted.contains(kind)) {
                    continue;
                }
                checked++;
                byte[] input = Base64.getDecoder().decode(row.get("input").asText());
                SanitizeOutcome outcome =
                        StructuralSanitizer.sanitize(
                                kind, input, FeedbackLimits.DEFAULT, false, false);
                String expectedOutput =
                        row.get("output").isNull() ? null : row.get("output").asText();
                String expectedError = row.get("error").isNull() ? null : row.get("error").asText();
                String actualOutput =
                        outcome.bytes() == null
                                ? null
                                : Base64.getEncoder().encodeToString(outcome.bytes());
                if (!java.util.Objects.equals(actualOutput, expectedOutput)
                        || !java.util.Objects.equals(outcome.error(), expectedError)) {
                    mismatches.add(
                            kind
                                    + ": TS "
                                    + (expectedError == null ? "ok" : expectedError)
                                    + ", Java "
                                    + (outcome.error() == null ? "ok" : outcome.error())
                                    + "; input "
                                    + row.get("input").asText());
                }
            }
        }
        if (!mismatches.isEmpty()) {
            fail(
                    mismatches.size()
                            + " of "
                            + checked
                            + " differ from TypeScript:\n"
                            + String.join(
                                    "\n", mismatches.subList(0, Math.min(5, mismatches.size()))));
        }
    }
}
