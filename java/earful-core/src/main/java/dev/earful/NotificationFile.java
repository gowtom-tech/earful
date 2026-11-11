package dev.earful;

/**
 * A file attached to a notification, under Earful's own name, never the visitor's.
 *
 * @param name {@code {n}.{ext}}, counting from 1
 * @param contentType its media type
 * @param bytes its sanitized content
 * @param isImage whether it is a picture
 */
public record NotificationFile(String name, String contentType, byte[] bytes, boolean isImage) {}
