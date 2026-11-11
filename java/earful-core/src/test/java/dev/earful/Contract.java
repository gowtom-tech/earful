package dev.earful;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;

/** The language-neutral contract files at the repository root ({@code contract/}). */
final class Contract {
    private static final ObjectMapper JSON = new ObjectMapper();

    private Contract() {}

    static Path dir() {
        String configured = System.getProperty("earful.contract");
        Path dir = configured != null ? Path.of(configured) : Path.of("..", "..", "contract");
        if (!Files.isRegularFile(dir.resolve("limits.json"))) {
            throw new IllegalStateException("contract/ not found at " + dir.toAbsolutePath());
        }
        return dir;
    }

    static JsonNode json(String relative) {
        try {
            return JSON.readTree(dir().resolve(relative).toFile());
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    static byte[] bytes(String relative) {
        try {
            return Files.readAllBytes(dir().resolve(relative));
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    static boolean exists(String relative) {
        return Files.exists(dir().resolve(relative));
    }

    static FileKind kind(String name) {
        return FileKind.valueOf(name.toUpperCase(java.util.Locale.ROOT));
    }
}
