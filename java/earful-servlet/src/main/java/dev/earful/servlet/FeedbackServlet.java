package dev.earful.servlet;

import dev.earful.FeedbackService;
import dev.earful.MessageKeys;
import dev.earful.RateLimiter;
import dev.earful.RawSubmission;
import dev.earful.SubmissionContext;
import dev.earful.SubmitResult;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * The feedback endpoint (docs/contract.md): {@code POST} with multipart/form-data or JSON, answered
 * 202 with the report id, or problem details (400, 413, 415, 429). Every response is marked
 * nosniff. Reads the body itself, bounded by {@code maxRequestBytes}, so it does not depend on the
 * servlet container's multipart settings. Mount it at any path.
 */
public final class FeedbackServlet extends jakarta.servlet.http.HttpServlet {
    private static final long serialVersionUID = 1L;

    private static final System.Logger LOG = System.getLogger(FeedbackServlet.class.getName());

    private static final String NOSNIFF = "nosniff";
    private static final String JSON = "application/json";
    private static final String MULTIPART = "multipart/form-data";

    private static final Map<Integer, String> PROBLEM_TITLES =
            new LinkedHashMap<>(
                    Map.of(
                            400, "One or more validation errors occurred.",
                            413, "Content too large.",
                            415, "Unsupported media type.",
                            429, "Too many requests.",
                            500, "The report could not be stored. Please try again."));

    private final transient FeedbackService service;
    private final transient @Nullable RateLimiter rateLimiter;
    private final transient Function<jakarta.servlet.http.HttpServletRequest, String> clientKey;
    private final transient Function<jakarta.servlet.http.HttpServletRequest, SubmissionContext>
            identify;
    private final boolean storeUserAgent;
    private final transient @Nullable
            Function<jakarta.servlet.http.HttpServletRequest, @Nullable String>
            remoteIp;

    private FeedbackServlet(Builder builder) {
        this.service = builder.service;
        this.rateLimiter = builder.rateLimiter;
        this.clientKey = builder.clientKey;
        this.identify = builder.identify;
        this.storeUserAgent = builder.storeUserAgent;
        this.remoteIp = builder.remoteIp;
    }

    /** A builder for an endpoint submitting to {@code service}. */
    public static Builder builder(FeedbackService service) {
        return new Builder(service);
    }

    @Override
    protected void doPost(
            jakarta.servlet.http.HttpServletRequest request,
            jakarta.servlet.http.HttpServletResponse response)
            throws IOException {
        response.setHeader("X-Content-Type-Options", NOSNIFF);
        try {
            rateLimitCheck(request, response);
        } catch (RateLimitException e) {
            return;
        }
        byte[] body;
        try {
            body = readBoundedBody(request);
        } catch (BodyTooLargeException e) {
            writeProblem(
                    response,
                    413,
                    Map.of("request", List.of(service.say(MessageKeys.REQUEST_TOO_LARGE))));
            return;
        }
        String contentType = request.getContentType();
        String mediaType = mediaTypeOf(contentType);
        if (!MULTIPART.equals(mediaType) && !JSON.equals(mediaType)) {
            writeProblem(
                    response,
                    415,
                    Map.of(
                            "request",
                            List.of(service.say(MessageKeys.REQUEST_UNSUPPORTED_MEDIA_TYPE))));
            return;
        }
        @Nullable RawSubmission raw;
        if (JSON.equals(mediaType)) raw = parseJsonBody(body);
        else raw = parseMultipartBody(body, contentType);
        if (raw == null) {
            writeProblem(
                    response,
                    400,
                    Map.of("request", List.of(service.say(MessageKeys.REQUEST_MALFORMED))));
            return;
        }
        SubmissionContext ctx = identify.apply(request);
        String userAgent = storeUserAgent ? request.getHeader("User-Agent") : null;
        SubmissionContext submission =
                new SubmissionContext(
                        ctx.reporterId(),
                        ctx.reporterLabel(),
                        userAgent,
                        // Only when the host asks: an IP sent to a verifier is personal data
                        // leaving the server (docs/privacy.md).
                        remoteIp == null ? null : remoteIp.apply(request));
        try {
            SubmitResult result = service.submit(raw, submission);
            if (result instanceof SubmitResult.Accepted accepted) {
                response.setStatus(202);
                response.setContentType(JSON + "; charset=utf-8");
                response.getWriter().write(Json.write(Map.of("id", accepted.id().toString())));
                return;
            }
            if (result instanceof SubmitResult.Invalid invalid) {
                writeProblem(response, 400, invalid.errors());
                return;
            }
        } catch (RuntimeException e) {
            // The report was not stored (the visitor can retry): logged, never silent.
            LOG.log(System.Logger.Level.ERROR, "Feedback report could not be stored", e);
            writeProblem(response, 500, null);
        }
    }

    /** Check the rate limit; writes the 429 response and returns when over the limit. */
    private void rateLimitCheck(
            jakarta.servlet.http.HttpServletRequest request,
            jakarta.servlet.http.HttpServletResponse response)
            throws IOException, RateLimitException {
        @Nullable RateLimiter limiter = rateLimiter;
        if (limiter == null) return;
        RateLimiter.RateLimitDecision decision = limiter.take(clientKey.apply(request));
        if (decision.allowed()) return;
        response.setHeader("Retry-After", String.valueOf(decision.retryAfterSeconds()));
        writeProblem(
                response,
                429,
                Map.of("request", List.of(service.say(MessageKeys.REQUEST_RATE_LIMITED))));
        throw new RateLimitException(decision.retryAfterSeconds());
    }

    /** Read at most maxBytes; throws when over the limit. */
    private byte[] readBoundedBody(jakarta.servlet.http.HttpServletRequest request)
            throws IOException {
        long maxBytes = service.limits().maxRequestBytes();
        long cl = request.getContentLengthLong(); // -1 when unknown (chunked)
        if (cl > maxBytes) {
            throw new BodyTooLargeException();
        }
        long total = 0;
        int bufSize = (int) Math.min(cl >= 0 ? cl : 8192, Math.min(maxBytes, 65536));
        java.io.ByteArrayOutputStream out =
                new java.io.ByteArrayOutputStream(Math.max(bufSize, 256));
        byte[] buf = new byte[8192];
        // because: the container owns the request stream and closes it.
        @SuppressWarnings("PMD.CloseResource")
        InputStream in = request.getInputStream();
        int n;
        while ((n = in.read(buf)) > 0) {
            if (total + n > maxBytes) {
                throw new BodyTooLargeException();
            }
            out.write(buf, 0, n);
            total += n;
        }
        return out.toByteArray();
    }

    /**
     * Parses a JSON body; null when it is not a JSON object. A field that is not a string counts as
     * missing, as in the TypeScript and .NET servers.
     */
    private static @Nullable RawSubmission parseJsonBody(byte[] body) {
        String text = strictUtf8(body);
        if (text == null || !(Json.parse(text).orElse(null) instanceof Map<?, ?> map)) {
            return null;
        }
        return new RawSubmission(
                text(map, "category"),
                text(map, "message"),
                text(map, "contactEmail"),
                text(map, "page"),
                Collections.emptyList(),
                text(map, "website"),
                text(map, "challengeToken"));
    }

    /**
     * The body as UTF-8, or null when it is not valid UTF-8: JSON must be (RFC 8259), and a lenient
     * decode would turn the invalid bytes into U+FFFD the visitor never sent.
     */
    private static @Nullable String strictUtf8(byte[] body) {
        try {
            return StandardCharsets.UTF_8
                    .newDecoder()
                    .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                    .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
                    .decode(java.nio.ByteBuffer.wrap(body))
                    .toString();
        } catch (java.nio.charset.CharacterCodingException e) {
            return null;
        }
    }

    private static @Nullable String text(Map<?, ?> map, String name) {
        return map.get(name) instanceof String s ? s : null;
    }

    /** Parse a multipart body; returns null when malformed. */
    private @Nullable RawSubmission parseMultipartBody(byte[] body, @Nullable String contentType) {
        @Nullable String boundary = MultipartForm.boundary(contentType);
        if (boundary == null) {
            // Multipart with no boundary: treat as malformed
            return null;
        }
        List<MultipartForm.Part> parts;
        try {
            parts = MultipartForm.parse(body, boundary);
        } catch (MalformedRequestException e) {
            return null;
        }
        MultipartFields fields = new MultipartFields();
        for (MultipartForm.Part part : parts) {
            if (part.isFile()) {
                if ("files".equals(part.name())) fields.files.add(part.data());
            } else {
                fields.setField(part.name(), part.text());
            }
        }
        return new RawSubmission(
                fields.category,
                fields.message,
                fields.contactEmail,
                fields.page,
                fields.files,
                fields.website,
                fields.challengeToken);
    }

    /** Accumulator for multipart form fields (avoids complexity in parseMultipartBody). */
    private static final class MultipartFields {
        @org.jspecify.annotations.Nullable String category;
        @org.jspecify.annotations.Nullable String message;
        @org.jspecify.annotations.Nullable String contactEmail;
        @org.jspecify.annotations.Nullable String page;
        @org.jspecify.annotations.Nullable String website;
        @org.jspecify.annotations.Nullable String challengeToken;
        final java.util.List<byte[]> files = new java.util.ArrayList<>();

        void setField(String name, @org.jspecify.annotations.Nullable String value) {
            if (value == null) return;
            if ("category".equals(name) && category == null) category = value;
            else if ("message".equals(name) && message == null) message = value;
            else if ("contactEmail".equals(name) && contactEmail == null) contactEmail = value;
            else if ("page".equals(name) && page == null) page = value;
            else if ("website".equals(name) && website == null) website = value;
            else if ("challengeToken".equals(name) && challengeToken == null)
                challengeToken = value;
        }
    }

    /** Extract the media type from a Content-Type header (case-insensitive, params ignored). */
    private static String mediaTypeOf(@Nullable String contentType) {
        if (contentType == null) return "";
        int semi = contentType.indexOf(';');
        String mt = semi >= 0 ? contentType.substring(0, semi) : contentType;
        return mt.trim().toLowerCase(Locale.ROOT);
    }

    /** Writes a problem with this endpoint's title for the status. */
    private static void writeProblem(
            jakarta.servlet.http.HttpServletResponse response,
            int status,
            @Nullable Map<String, List<String>> errors)
            throws IOException {
        ProblemWriter.write(response, status, PROBLEM_TITLES.getOrDefault(status, ""), errors);
    }

    /** Builds a {@link FeedbackServlet}. */
    public static final class Builder {
        private final FeedbackService service;
        private @Nullable RateLimiter rateLimiter = new dev.earful.TokenBucketRateLimiter();
        private Function<jakarta.servlet.http.HttpServletRequest, String> clientKey =
                request -> "endpoint";
        private Function<jakarta.servlet.http.HttpServletRequest, SubmissionContext> identify =
                request -> SubmissionContext.ANONYMOUS;
        private boolean storeUserAgent;
        private @Nullable Function<jakarta.servlet.http.HttpServletRequest, @Nullable String>
                remoteIp;

        private Builder(FeedbackService service) {
            this.service = service;
        }

        /** The flood guard; 10 a minute by default. Null turns it off. */
        public Builder rateLimiter(@Nullable RateLimiter rateLimiter) {
            this.rateLimiter = rateLimiter;
            return this;
        }

        /**
         * Which bucket a request takes from: one for the whole endpoint by default. Per user or per
         * address only from values your own infrastructure sets, never from a header a client
         * chose.
         */
        public Builder clientKey(
                Function<jakarta.servlet.http.HttpServletRequest, String> clientKey) {
            this.clientKey = clientKey;
            return this;
        }

        /** The reporter's id and label from the host's own session; never read from the body. */
        public Builder identify(
                Function<jakarta.servlet.http.HttpServletRequest, SubmissionContext> identify) {
            this.identify = identify;
            return this;
        }

        /** Store the request's User-Agent with the report (off by default). */
        public Builder storeUserAgent(boolean storeUserAgent) {
            this.storeUserAgent = storeUserAgent;
            return this;
        }

        /**
         * The visitor's IP, passed to the human-check verifier (for Turnstile's remote IP field).
         * Unset by default, so no IP leaves the server: Turnstile works without it. For example
         * {@code HttpServletRequest::getRemoteAddr} behind a proxy that sets it from trusted
         * forwarded headers.
         */
        public Builder remoteIp(
                @Nullable Function<jakarta.servlet.http.HttpServletRequest, @Nullable String>
                        remoteIp) {
            this.remoteIp = remoteIp;
            return this;
        }

        /** The servlet. */
        public FeedbackServlet build() {
            return new FeedbackServlet(this);
        }
    }
}
