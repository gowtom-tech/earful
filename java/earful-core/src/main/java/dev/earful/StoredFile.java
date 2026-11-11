package dev.earful;

/**
 * A file as the file store kept it.
 *
 * @param key the store's key, {@code {reportId}/{n}.{ext}}
 * @param contentType its media type
 * @param size its size in bytes, after sanitizing
 */
public record StoredFile(String key, String contentType, long size) {}
