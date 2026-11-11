package dev.earful;

/** Every width and height a file declares: the first, the longest side, the largest area. */
final class Sizes {
    private long firstWidth = -1;
    private long firstHeight = -1;
    private long maxSide;
    private long maxArea;

    /**
     * Adds one declared size. Sides are non-negative; an area past {@code Long.MAX_VALUE}
     * saturates.
     */
    void add(long width, long height) {
        if (firstWidth < 0) {
            firstWidth = width;
            firstHeight = height;
        }
        maxSide = Math.max(maxSide, Math.max(width, height));
        long area = width > 0 && height > Long.MAX_VALUE / width ? Long.MAX_VALUE : width * height;
        maxArea = Math.max(maxArea, area);
    }

    boolean hasFirst() {
        return firstWidth >= 0;
    }

    /** The first declared width, 0 when none. */
    long firstWidth() {
        return Math.max(firstWidth, 0);
    }

    /** The first declared height, 0 when none. */
    long firstHeight() {
        return Math.max(firstHeight, 0);
    }

    long maxSide() {
        return maxSide;
    }

    long maxArea() {
        return maxArea;
    }
}
