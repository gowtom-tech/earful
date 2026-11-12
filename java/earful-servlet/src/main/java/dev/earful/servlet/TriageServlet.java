package dev.earful.servlet;

import dev.earful.FileStore;
import dev.earful.TriageStore;
import jakarta.servlet.http.HttpServlet;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * The triage API (docs/triage.md) as a servlet: people and agents list reports, read one, download
 * its files and record decisions, each request with {@code Authorization: Bearer <token>}. Mount it
 * at a prefix with a wildcard (e.g. {@code /triage/*}); routes are relative to it: {@code GET
 * /reports}, {@code GET /reports/{ref}}, {@code GET /reports/{ref}/files/{n}}, {@code POST
 * /reports/{ref}/status}. Never shows the reply email, the reporter id or file storage keys. Put it
 * behind HTTPS only; it does not rate-limit, since every caller holds a token you issued.
 */
public final class TriageServlet extends HttpServlet {
    private static final long serialVersionUID = 1L;

    private final transient TriageStore store;
    private final transient @Nullable FileStore files;
    private final transient List<byte[]> tokenDigests;

    private TriageServlet(Builder builder) {
        this.store = builder.store;
        this.files = builder.files;
        this.tokenDigests = List.copyOf(builder.tokenDigests);
    }

    /** A builder for the API over {@code store}. */
    public static Builder builder(TriageStore store) {
        return new Builder(store);
    }

    @Override
    protected void service(HttpServletRequest request, HttpServletResponse response)
            throws IOException {
        throw new UnsupportedOperationException(
                "not implemented yet (" + java.util.Objects.hash(store, files, tokenDigests) + ")");
    }

    /** Builds a {@link TriageServlet}. */
    public static final class Builder {
        private final TriageStore store;
        private @Nullable FileStore files;
        private final List<byte[]> tokenDigests = new ArrayList<>();

        private Builder(TriageStore store) {
            this.store = store;
        }

        /** Where the reports' files are, for downloads; without it, file downloads answer 404. */
        public Builder files(@Nullable FileStore files) {
            this.files = files;
            return this;
        }

        /**
         * A bearer token callers may use (add one per caller). Kept only as a SHA-256 digest and
         * compared in constant time.
         */
        public Builder token(String token) {
            if (token.isBlank()) {
                throw new IllegalArgumentException("A triage token may not be blank.");
            }
            try {
                tokenDigests.add(
                        java.security.MessageDigest.getInstance("SHA-256")
                                .digest(token.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
            } catch (java.security.NoSuchAlgorithmException e) {
                throw new IllegalStateException("SHA-256 is part of every Java runtime", e);
            }
            return this;
        }

        /**
         * The servlet.
         *
         * @throws IllegalStateException without any token
         */
        public TriageServlet build() {
            if (tokenDigests.isEmpty()) {
                throw new IllegalStateException(
                        "Earful triage needs at least one token: call token(...).");
            }
            return new TriageServlet(this);
        }
    }
}
