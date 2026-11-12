package dev.earful;

import dev.earful.Mp4Parser.Box;
import dev.earful.Mp4Parser.SampleSizes;
import dev.earful.Mp4Parser.State;
import dev.earful.Mp4Parser.Stsc;
import dev.earful.Mp4Parser.Track;
import dev.earful.Mp4Parser.VideoStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * Where an MP4's samples lie, from the sample tables and from fragments: every track's samples must
 * be locatable, media samples lie in a kept mdat, video samples are read, and every byte of a kept
 * mdat no kept sample covers is zeroed. Timed metadata and text samples are zeroed, or the file is
 * flagged when that cannot be done safely.
 */
final class Mp4Samples {
    private Mp4Samples() {}

    /** No default sample size: neither tfhd nor trex gave one. */
    private static final long NO_SIZE = -1;

    /** Bytes {@code [start, end)} of the file: samples, or the data of a kept mdat. */
    static final class Run {
        final long start;
        long end;

        /** From the sample tables, the index of the run's first sample. */
        final long first;

        Run(long start, long end, long first) {
            this.start = start;
            this.end = end;
            this.first = first;
        }

        Run(long start, long end) {
            this(start, end, 0);
        }
    }

    /** Everything one pass over the samples needs. */
    private static final class Scan {
        final Sizes sizes;

        /** The data of every kept mdat, in file order. */
        final List<Run> regions;

        /** Runs of kept samples: video, audio and other media, and metadata when allowed. */
        final List<Run> kept = new ArrayList<>();

        /** Runs of metadata samples to zero (empty when metadata tracks are allowed). */
        final List<Run> metadata = new ArrayList<>();

        final boolean allowMetadata;

        Scan(Sizes sizes, List<Run> regions, boolean allowMetadata) {
            this.sizes = sizes;
            this.regions = regions;
            this.allowMetadata = allowMetadata;
        }
    }

    /** Where a walk through one track's sample tables has got to. */
    private static final class TableWalk {
        final Track track;
        final Stsc stsc;
        final SampleSizes sizes;
        final long mdatBytes;
        final List<Run> runs = new ArrayList<>();
        long sample;
        long total;

        TableWalk(Track track, Stsc stsc, SampleSizes sizes, long mdatBytes) {
            this.track = track;
            this.stsc = stsc;
            this.sizes = sizes;
            this.mdatBytes = mdatBytes;
        }
    }

    /**
     * What a traf's tfhd says.
     *
     * @param track the track it names
     * @param base where its data offsets count from
     * @param defaultSize the default sample size, or {@link #NO_SIZE}
     */
    private record FragmentTrack(Track track, long base, long defaultSize) {}

    /** Where a traf has got to: its tfhd, and where a trun without an offset starts. */
    private static final class TrafCursor {
        final Box moof;
        final @Nullable Run mdat;
        @Nullable FragmentTrack tfhd;
        long next;

        TrafCursor(Box moof, @Nullable Run mdat) {
            this.moof = moof;
            this.mdat = mdat;
        }
    }

    /**
     * Locates and checks every sample, zeroes what no kept sample covers, and says what is left.
     */
    static Parsed scan(
            byte[] out,
            List<Box> boxes,
            State state,
            List<Run> regions,
            Sizes sizes,
            boolean allowMetadata) {
        Scan scan = new Scan(sizes, regions, allowMetadata);
        long mdatBytes = 0;
        for (Run r : regions) mdatBytes += r.end - r.start;
        for (Track t : state.tracks) tableSamples(out, scan, t, mdatBytes);
        boolean fragmented = false;
        for (int i = 0; i < boxes.size(); i++) {
            if (!"moof".equals(boxes.get(i).type())) continue;
            fragmented = true;
            Box next = i + 1 < boxes.size() ? boxes.get(i + 1) : null;
            Run mdat =
                    next != null && "mdat".equals(next.type())
                            ? new Run(next.payload(), next.end())
                            : null;
            fragmentSamples(out, scan, state, new TrafCursor(boxes.get(i), mdat));
        }
        // GPS and sensor readings live in the metadata tracks' samples: zero them, or refuse.
        boolean hasMetadata = state.tracks.stream().anyMatch(t -> t.metadata);
        boolean metadataTrack =
                hasMetadata && !allowMetadata && !metadataZeroable(scan, fragmented);
        if (!metadataTrack) zeroUncovered(out, regions, scan.kept);
        return new Parsed(out, sizes, 1, metadataTrack);
    }

    // ---------- Sample tables ----------

    /**
     * One track's samples from its tables: media must lie in a kept mdat; metadata samples are
     * zeroed unless allowed; every kept video sample is read.
     */
    private static void tableSamples(byte[] out, Scan scan, Track t, long mdatBytes) {
        for (Run run : trackRuns(out, t, mdatBytes)) {
            if (run.end <= run.start) continue;
            if (t.metadata && !scan.allowMetadata) {
                scan.metadata.add(run);
                continue;
            }
            boolean inside = insideRegion(scan.regions, run.start, run.end);
            if (!inside && (!t.metadata || t.video != null)) throw Mp4Parser.fail();
            scan.kept.add(run);
            VideoStream video = t.video;
            SampleSizes sizes = t.sampleSizes;
            if (video != null && sizes != null) videoChunk(out, scan.sizes, video, sizes, run);
        }
    }

    /**
     * Where a track's samples lie, one run per chunk (a chunk's samples are contiguous): its offset
     * and the sum of its samples' sizes, with the first sample's index. Malformed when the tables
     * do not agree, or declare more sample bytes than the kept mdats hold. Work grows with the
     * chunks and samples the tables hold, never with what they declare beyond the file.
     */
    private static List<Run> trackRuns(byte[] out, Track t, long mdatBytes) {
        SampleSizes sizes = t.sampleSizes;
        if (sizes == null || sizes.count() == 0) return List.of();
        Stsc stsc = t.stsc;
        if (stsc == null || stsc.count() == 0 || t.chunks.size() == 0) throw Mp4Parser.fail();
        TableWalk walk = new TableWalk(t, stsc, sizes, mdatBytes);
        for (int e = 0; e < stsc.count(); e++) stscEntry(out, walk, e);
        if (walk.sample != sizes.count()) throw Mp4Parser.fail();
        return walk.runs;
    }

    /** The chunks of one stsc entry, each a run. */
    private static void stscEntry(byte[] out, TableWalk walk, int e) {
        int chunks = walk.track.chunks.size();
        int at = walk.stsc.at() + e * 12;
        long firstChunk = Binary.u32be(out, at);
        long perChunk = Binary.u32be(out, at + 4);
        long nextFirst = e + 1 < walk.stsc.count() ? Binary.u32be(out, at + 12) : chunks + 1L;
        if (firstChunk < 1 || nextFirst <= firstChunk || firstChunk > chunks) {
            throw Mp4Parser.fail();
        }
        for (long c = firstChunk; c < nextFirst && c <= chunks; c++) {
            if (perChunk > walk.sizes.count() - walk.sample) throw Mp4Parser.fail();
            long length = chunkLength(out, walk.sizes, walk.sample, perChunk);
            if (length > walk.mdatBytes - walk.total) throw Mp4Parser.fail();
            walk.total += length;
            long start = walk.track.chunks.get((int) (c - 1));
            walk.runs.add(new Run(start, start + length, walk.sample));
            walk.sample += perChunk;
        }
    }

    /** The bytes of {@code count} samples from sample {@code first}; Long.MAX_VALUE if past it. */
    private static long chunkLength(byte[] out, SampleSizes sizes, long first, long count) {
        if (sizes.field() == 32 && sizes.constant() != 0) {
            return count > Long.MAX_VALUE / sizes.constant()
                    ? Long.MAX_VALUE
                    : sizes.constant() * count;
        }
        long length = 0;
        for (long k = 0; k < count; k++) length += sampleSize(out, sizes, first + k);
        return length;
    }

    /** Sample {@code i}'s size from stsz or stz2. */
    private static long sampleSize(byte[] out, SampleSizes sizes, long i) {
        return switch (sizes.field()) {
            case 32 ->
                    sizes.constant() != 0
                            ? sizes.constant()
                            : Binary.u32be(out, sizes.at() + (int) (i * 4));
            case 16 -> Binary.u16be(out, sizes.at() + (int) (i * 2));
            case 8 -> out[sizes.at() + (int) i] & 0xFF;
            default -> {
                int both = out[sizes.at() + (int) (i >>> 1)] & 0xFF;
                yield i % 2 == 0 ? both >>> 4 : both & 0x0F;
            }
        };
    }

    /** The samples of one chunk of a video track, each read as NAL units. */
    private static void videoChunk(
            byte[] out, Sizes found, VideoStream video, SampleSizes sizes, Run run) {
        long at = run.start;
        for (long i = run.first; at < run.end; i++) {
            long length = sampleSize(out, sizes, i);
            Mp4Video.sample(out, at, at + length, video, found);
            at += length;
        }
    }

    // ---------- Fragments ----------

    /** A moof's trafs, whose samples must lie in the mdat right after it. */
    private static void fragmentSamples(byte[] out, Scan scan, State state, TrafCursor moof) {
        Mp4Parser.children(
                out,
                moof.moof.payload(),
                moof.moof.end(),
                traf -> {
                    if (!"traf".equals(traf.type())) return;
                    TrafCursor cursor = new TrafCursor(moof.moof, moof.mdat);
                    Mp4Parser.children(
                            out,
                            traf.payload(),
                            traf.end(),
                            box -> trafChild(out, scan, state, box, cursor));
                });
    }

    private static void trafChild(byte[] out, Scan scan, State state, Box box, TrafCursor cursor) {
        if ("tfhd".equals(box.type())) {
            FragmentTrack tfhd = tfhd(out, box, cursor.moof, state);
            cursor.tfhd = tfhd;
            cursor.next = tfhd.base();
        } else if ("trun".equals(box.type())) {
            cursor.next = trun(out, scan, state, box, cursor);
        }
    }

    /** tfhd (ISO 14496-12 8.8.7): track_ID, then the fields its flags announce. */
    private static FragmentTrack tfhd(byte[] out, Box box, Box moof, State state) {
        int p = box.payload();
        if (p + 8 > box.end()) throw Mp4Parser.fail();
        long flags = Binary.u32be(out, p) & 0xFFFFFF;
        long id = Binary.u32be(out, p + 4);
        // track_ID 0 is no track's (one without a tkhd has id 0 here).
        Track track = (id != 0) ? trackById(state, id) : null;
        if (track == null) throw Mp4Parser.fail();
        int q = p + 8;
        long base = moof.start();
        if ((flags & 0x1) != 0) {
            fits(box, q, 8);
            base = Mp4Parser.u64be(out, q);
            q += 8;
        }
        q = skip(box, q, flags, 0x2); // sample_description_index
        q = skip(box, q, flags, 0x8); // default_sample_duration
        long defaultSize = state.trexSizes.getOrDefault(id, NO_SIZE);
        if ((flags & 0x10) != 0) {
            fits(box, q, 4);
            defaultSize = Binary.u32be(out, q);
        }
        return new FragmentTrack(track, base, defaultSize);
    }

    private static void fits(Box box, int at, int bytes) {
        if (at + bytes > box.end()) throw Mp4Parser.fail();
    }

    /** Past a 4-byte field when {@code flag} announces it. */
    private static int skip(Box box, int at, long flags, int flag) {
        if ((flags & flag) == 0) return at;
        fits(box, at, 4);
        return at + 4;
    }

    private static Track trackById(State state, long id) {
        for (Track t : state.tracks) {
            if (t.id == id) return t;
        }
        throw Mp4Parser.fail();
    }

    /**
     * trun (ISO 14496-12 8.8.8): samples from data_offset past the base, or right after the
     * previous trun's. Returns where the next trun starts.
     */
    private static long trun(byte[] out, Scan scan, State state, Box box, TrafCursor cursor) {
        FragmentTrack f = cursor.tfhd;
        if (f == null) throw Mp4Parser.fail();
        int p = box.payload();
        if (p + 8 > box.end()) throw Mp4Parser.fail();
        long flags = Binary.u32be(out, p) & 0xFFFFFF;
        long count = Binary.u32be(out, p + 4);
        long q = p + 8L;
        long at = cursor.next;
        if ((flags & 0x1) != 0) {
            if (q + 4 > box.end()) throw Mp4Parser.fail();
            at = f.base() + (int) Binary.u32be(out, (int) q);
            q += 4;
        }
        if ((flags & 0x4) != 0) q += 4; // first_sample_flags
        int width = 4 * Long.bitCount(flags & 0xF00);
        if (q > box.end() || count * width > box.end() - q) throw Mp4Parser.fail();
        Mp4Parser.countSamples(state, count);
        for (long i = 0; i < count; i++) {
            long length = trunSampleSize(out, flags, q + i * width, f);
            fragmentSample(out, scan, f.track(), at, at + length, cursor.mdat);
            at += length;
        }
        return at;
    }

    /** A trun sample's size: its own when the flags list sizes, else the default. */
    private static long trunSampleSize(byte[] out, long flags, long fields, FragmentTrack f) {
        if ((flags & 0x200) != 0) {
            long sizeAt = (flags & 0x100) != 0 ? fields + 4 : fields;
            return Binary.u32be(out, (int) sizeAt);
        }
        if (f.defaultSize() == NO_SIZE) throw Mp4Parser.fail();
        return f.defaultSize();
    }

    /** One fragment sample, which must lie inside the mdat after the moof. */
    private static void fragmentSample(
            byte[] out, Scan scan, Track track, long start, long end, @Nullable Run mdat) {
        if (mdat == null || start < mdat.start || end > mdat.end) throw Mp4Parser.fail();
        if (end <= start) return;
        List<Run> runs = track.metadata && !scan.allowMetadata ? scan.metadata : scan.kept;
        Run last = runs.isEmpty() ? null : runs.get(runs.size() - 1);
        if (last != null && last.end == start) last.end = end;
        else runs.add(new Run(start, end));
        VideoStream video = track.video;
        if (video != null) Mp4Video.sample(out, start, end, video, scan.sizes);
    }

    // ---------- Runs ----------

    /** Sorts runs (in place) and merges those that touch or overlap into new runs. */
    private static List<Run> mergeRuns(List<Run> runs) {
        runs.sort(Comparator.comparingLong(r -> r.start));
        List<Run> merged = new ArrayList<>();
        for (Run r : runs) {
            Run last = merged.isEmpty() ? null : merged.get(merged.size() - 1);
            if (last != null && r.start <= last.end) last.end = Math.max(last.end, r.end);
            else merged.add(new Run(r.start, r.end));
        }
        return merged;
    }

    /** The index of the last run (sorted by start) starting at or before {@code at}, or -1. */
    private static int lastStartingAtOrBefore(List<Run> runs, long at) {
        int lo = 0;
        int hi = runs.size();
        while (lo < hi) {
            int mid = (lo + hi) >>> 1;
            if (runs.get(mid).start <= at) lo = mid + 1;
            else hi = mid;
        }
        return lo - 1;
    }

    private static boolean insideRegion(List<Run> regions, long start, long end) {
        int i = lastStartingAtOrBefore(regions, start);
        return i >= 0 && end <= regions.get(i).end;
    }

    /**
     * Zeroes every byte of the kept mdats that no kept sample covers: whatever was hidden between
     * or after the samples (a ZIP, a dashcam's GPS records), and the metadata samples.
     */
    private static void zeroUncovered(byte[] out, List<Run> regions, List<Run> kept) {
        List<Run> covered = mergeRuns(kept);
        int i = 0;
        for (Run region : regions) {
            long at = region.start;
            while (i < covered.size() && covered.get(i).start < region.end) {
                Run c = covered.get(i);
                if (c.start > at) Arrays.fill(out, (int) at, (int) c.start, (byte) 0);
                at = Math.max(at, c.end);
                if (c.end > region.end) break; // it runs on into the next region
                i++;
            }
            if (at < region.end) Arrays.fill(out, (int) at, (int) region.end, (byte) 0);
        }
    }

    /**
     * Metadata samples can be zeroed when every one lies inside a kept mdat and none overlaps a
     * kept sample (zeroing it would damage the video, keeping it would keep the GPS).
     */
    private static boolean metadataZeroable(Scan scan, boolean fragmented) {
        if (fragmented && !scan.metadata.isEmpty())
            return false; // fragment samples are not checked against each other
        List<Run> kept = mergeRuns(new ArrayList<>(scan.kept));
        for (Run r : scan.metadata) {
            if (!insideRegion(scan.regions, r.start, r.end)) return false;
            int before = lastStartingAtOrBefore(kept, r.end - 1);
            if (before >= 0 && kept.get(before).end > r.start) return false;
        }
        return true;
    }
}
