package dev.earful;

import java.util.List;

/**
 * The limits a server enforces. The defaults are contract v1's ({@code contract/limits.json}).
 *
 * @param maxMessageLength UTF-16 code units, after trimming
 * @param maxEmailLength characters
 * @param maxPageLength characters kept of the page path
 * @param maxFiles files per report; 0 turns attachments off
 * @param maxImageBytes per picture, as uploaded
 * @param maxVideoBytes per video, as uploaded
 * @param maxTotalFileBytes all files together, as uploaded
 * @param maxRequestBytes the whole request body
 * @param maxDimension declared width or height
 * @param maxPixels declared width x height
 * @param maxFrames animation frames
 * @param maxAnimationPixels frames x canvas width x canvas height
 * @param maxVideoSamples samples and chunks an MP4's tables declare, all tracks together
 * @param categories the accepted categories; the last is the fallback
 */
public record FeedbackLimits(
        int maxMessageLength,
        int maxEmailLength,
        int maxPageLength,
        int maxFiles,
        long maxImageBytes,
        long maxVideoBytes,
        long maxTotalFileBytes,
        long maxRequestBytes,
        int maxDimension,
        long maxPixels,
        int maxFrames,
        long maxAnimationPixels,
        long maxVideoSamples,
        List<String> categories) {

    private static final long MIB = 1024 * 1024;

    /** Contract v1's defaults. */
    public static final FeedbackLimits DEFAULT =
            new FeedbackLimits(
                    2000,
                    320,
                    200,
                    3,
                    3 * MIB,
                    8 * MIB,
                    9 * MIB + 512 * 1024,
                    10 * MIB,
                    10_000,
                    40_000_000,
                    1000,
                    200_000_000,
                    1_000_000,
                    List.of("bug", "idea", "other"));

    /** Copies the categories; there must be at least one. */
    public FeedbackLimits {
        categories = List.copyOf(categories);
        if (categories.isEmpty()) {
            throw new IllegalArgumentException("At least one category is needed.");
        }
    }

    /**
     * A builder starting from these limits: {@code
     * FeedbackLimits.DEFAULT.toBuilder().maxFiles(1).build()}.
     */
    public Builder toBuilder() {
        return new Builder(this);
    }

    /** Builds limits from others, changing only what is set. */
    public static final class Builder {
        private int maxMessageLength;
        private int maxEmailLength;
        private int maxPageLength;
        private int maxFiles;
        private long maxImageBytes;
        private long maxVideoBytes;
        private long maxTotalFileBytes;
        private long maxRequestBytes;
        private int maxDimension;
        private long maxPixels;
        private int maxFrames;
        private long maxAnimationPixels;
        private long maxVideoSamples;
        private List<String> categories;

        private Builder(FeedbackLimits from) {
            maxMessageLength = from.maxMessageLength;
            maxEmailLength = from.maxEmailLength;
            maxPageLength = from.maxPageLength;
            maxFiles = from.maxFiles;
            maxImageBytes = from.maxImageBytes;
            maxVideoBytes = from.maxVideoBytes;
            maxTotalFileBytes = from.maxTotalFileBytes;
            maxRequestBytes = from.maxRequestBytes;
            maxDimension = from.maxDimension;
            maxPixels = from.maxPixels;
            maxFrames = from.maxFrames;
            maxAnimationPixels = from.maxAnimationPixels;
            maxVideoSamples = from.maxVideoSamples;
            categories = from.categories;
        }

        /**
         * Sets maxMessageLength.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxMessageLength(int value) {
            maxMessageLength = value;
            return this;
        }

        /**
         * Sets maxEmailLength.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxEmailLength(int value) {
            maxEmailLength = value;
            return this;
        }

        /**
         * Sets maxPageLength.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxPageLength(int value) {
            maxPageLength = value;
            return this;
        }

        /**
         * Sets maxFiles.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxFiles(int value) {
            maxFiles = value;
            return this;
        }

        /**
         * Sets maxImageBytes.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxImageBytes(long value) {
            maxImageBytes = value;
            return this;
        }

        /**
         * Sets maxVideoBytes.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxVideoBytes(long value) {
            maxVideoBytes = value;
            return this;
        }

        /**
         * Sets maxTotalFileBytes.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxTotalFileBytes(long value) {
            maxTotalFileBytes = value;
            return this;
        }

        /**
         * Sets maxRequestBytes.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxRequestBytes(long value) {
            maxRequestBytes = value;
            return this;
        }

        /**
         * Sets maxDimension.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxDimension(int value) {
            maxDimension = value;
            return this;
        }

        /**
         * Sets maxPixels.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxPixels(long value) {
            maxPixels = value;
            return this;
        }

        /**
         * Sets maxFrames.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxFrames(int value) {
            maxFrames = value;
            return this;
        }

        /**
         * Sets maxAnimationPixels.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxAnimationPixels(long value) {
            maxAnimationPixels = value;
            return this;
        }

        /**
         * Sets maxVideoSamples.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder maxVideoSamples(long value) {
            maxVideoSamples = value;
            return this;
        }

        /**
         * Sets categories.
         *
         * @param value the new value
         * @return this builder
         */
        public Builder categories(List<String> value) {
            categories = value;
            return this;
        }

        /** The limits. */
        public FeedbackLimits build() {
            return new FeedbackLimits(
                    maxMessageLength,
                    maxEmailLength,
                    maxPageLength,
                    maxFiles,
                    maxImageBytes,
                    maxVideoBytes,
                    maxTotalFileBytes,
                    maxRequestBytes,
                    maxDimension,
                    maxPixels,
                    maxFrames,
                    maxAnimationPixels,
                    maxVideoSamples,
                    categories);
        }
    }
}
