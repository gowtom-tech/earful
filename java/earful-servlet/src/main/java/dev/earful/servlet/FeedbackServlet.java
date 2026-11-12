package dev.earful.servlet;

import dev.earful.FeedbackService;
import dev.earful.MessageKeys;
import dev.earful.RateLimiter;
import dev.earful.RawSubmission;
import dev.earful.SubmissionContext;
import dev.earful.SubmitResult;
import java.io.IOException;
import java.io.InputStream;
import java.io.PrintWriter;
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

    private static final String NOSNIFF = "nosniff";
    private static final String PROBLEM_JSON = "application/problem+json";
    private static final String JSON = "application/json";
    private static final String MULTIPART = "multipart/form-data";

    private static final Map<Integer, String> PROBLEM_TYPES =
            new LinkedHashMap<>(
                    Map.of(
                            400, "https://tools.ietf.org/html/rfc9110#section-15.5.1",
                            413, "https://tools.ietf.org/html/rfc9110#section-15.5.14",
                            415, "https://tools.ietf.org/html/rfc9110#section-15.5.16",
                            429, "https://tools.ietf.org/html/rfc6585#section-4",
                            500, "https://tools.ietf.org/html/rfc9110#section-15.6.1"));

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

    private FeedbackServlet(Builder builder) {
        this.service = builder.service;
        this.rateLimiter = builder.rateLimiter;
        this.clientKey = builder.clientKey;
        this.identify = builder.identify;
        this.storeUserAgent = builder.storeUserAgent;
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
                        ctx.reporterId(), ctx.reporterLabel(), userAgent, request.getRemoteAddr());
        try {
            SubmitResult result = service.submit(raw, submission);
            if (result instanceof SubmitResult.Accepted accepted) {
                response.setStatus(202);
                response.setContentType(JSON + "; charset=utf-8");
                response.getWriter().write("{\"id\":\"" + accepted.id() + "\"}");
                return;
            }
            if (result instanceof SubmitResult.Invalid invalid) {
                writeProblem(response, 400, invalid.errors());
                return;
            }
        } catch (RuntimeException e) {
            response.setStatus(500);
            return;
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
        @org.jspecify.annotations.Nullable
        Integer cl =
                request.getContentLengthLong() >= 0 ? (int) request.getContentLengthLong() : null;
        if (cl != null && cl > maxBytes) {
            throw new BodyTooLargeException();
        }
        long total = 0;
        int bufSize = Math.min(cl != null ? cl : 8192, (int) Math.min(maxBytes, 65536));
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

    /** Parse a JSON body; returns null when not a valid JSON object. */
    private @Nullable RawSubmission parseJsonBody(byte[] body) {
        Map<String, @Nullable String> map = JsonParser.parseStringObject(body);
        if (map == null) return null;
        return new RawSubmission(
                map.get("category"),
                map.get("message"),
                map.get("contactEmail"),
                map.get("page"),
                Collections.emptyList(),
                map.get("website"),
                map.get("challengeToken"));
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

    /** Write an application/problem+json response with given status and error map. */
    private void writeProblem(
            jakarta.servlet.http.HttpServletResponse response,
            int status,
            Map<String, List<String>> errors)
            throws IOException {
        response.setStatus(status);
        response.setContentType(PROBLEM_JSON + "; charset=utf-8");
        PrintWriter w = response.getWriter();
        String type = PROBLEM_TYPES.getOrDefault(status, "about:blank");
        String title = PROBLEM_TITLES.getOrDefault(status, "");
        w.write(
                "{\"type\":\""
                        + escape(type)
                        + "\",\"title\":\""
                        + escape(title)
                        + "\",\"status\":"
                        + status
                        + ",\"errors\":{");
        boolean first = true;
        for (Map.Entry<String, List<String>> entry : errors.entrySet()) {
            if (!first) w.write(',');
            first = false;
            w.write("\"" + escape(entry.getKey()) + "\":[");
            boolean efirst = true;
            for (String msg : entry.getValue()) {
                if (!efirst) w.write(',');
                efirst = false;
                w.write("\"" + escape(msg) + "\"");
            }
            w.write(']');
        }
        w.write("}}");
    }

    /** JSON-escape a string (only what JSON requires). */
    private static String escape(String s) {
        if (s == null || s.isEmpty()) return "";
        StringBuilder sb = new StringBuilder(s.length() * 2);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"') sb.append("\\\"");
            else if (c == '\\') sb.append("\\\\");
            else if (c == '\b') sb.append("\\b");
            else if (c == '\f') sb.append("\\f");
            else if (c == '\n') sb.append("\\n");
            else if (c == '\r') sb.append("\\r");
            else if (c == '\t') sb.append("\\t");
            else if (c < 0x20) sb.append("\\u").append(String.format("%04x", (int) c));
            else sb.append(c);
        }
        return sb.toString();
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

        /** The servlet. */
        public FeedbackServlet build() {
            return new FeedbackServlet(this);
        }
    }
}
