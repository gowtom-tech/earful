package dev.earful.servlet;

import dev.earful.FeedbackReport;
import dev.earful.FeedbackStatus;
import dev.earful.FileStore;
import dev.earful.StoredFile;
import dev.earful.TriageStore;
import io.opentelemetry.api.OpenTelemetry;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * The triage API (docs/triage.md) as a servlet: people and agents list reports, read one, download
 * its files and record decisions, each request with {@code Authorization: Bearer <token>}. Mount it
 * at a prefix with a wildcard (e.g. {@code /triage/*}); routes are relative to it: {@code GET
 * /reports}, {@code GET /reports/{ref}}, {@code GET /reports/{ref}/files/{n}}, {@code POST
 * /reports/{ref}/status}. Never shows the reply email, the reporter id or file storage keys. Put it
 * behind HTTPS only; it does not rate-limit, since every caller holds a token you issued.
 */
public final class TriageServlet extends jakarta.servlet.http.HttpServlet {
    private static final long serialVersionUID = 1L;

    private static final int MAX_BODY = 64 * 1024;
    private static final int DEFAULT_LIMIT = 50;
    private static final String INVALID = "One or more validation errors occurred.";
    private static final String REPORT_NOT_FOUND = "Report not found.";
    private static final String FILE_NOT_FOUND = "File not found.";

    /** Positions and limits: digits only, so "1e0" or "+1" are not numbers here. */
    private static final Pattern DIGITS = Pattern.compile("[0-9]{1,9}");

    private static final Pattern BEARER =
            Pattern.compile("Bearer\\s+(\\S+)\\s*", Pattern.CASE_INSENSITIVE);

    /** Characters allowed in a download's file name. */
    private static final Pattern UNSAFE_NAME = Pattern.compile("[^A-Za-z0-9_.-]");

    private final transient TriageStore store;
    private final transient @Nullable FileStore files;
    private final transient List<byte[]> tokenDigests;
    private final transient @Nullable OpenTelemetry openTelemetry;

    private TriageServlet(Builder builder) {
        this.store = builder.store;
        this.files = builder.files;
        this.tokenDigests = List.copyOf(builder.tokenDigests);
        this.openTelemetry = builder.openTelemetry;
    }

    /** A builder for the API over {@code store}. */
    public static Builder builder(TriageStore store) {
        return new Builder(store);
    }

    @Override
    protected void service(HttpServletRequest request, HttpServletResponse response)
            throws IOException {
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Cache-Control", "no-store");
        if (!authenticated(request.getHeader("Authorization"))) {
            response.setHeader("WWW-Authenticate", "Bearer");
            ProblemWriter.write(response, 401, "Authentication required.", null);
            return;
        }
        route(request, response);
    }

    /**
     * Anything else under the prefix: 404, after the token check, so nothing is learned without
     * one.
     */
    private void route(HttpServletRequest request, HttpServletResponse response)
            throws IOException {
        String[] parts =
                (request.getPathInfo() == null ? "" : request.getPathInfo()).split("/", -1);
        switch (request.getMethod() + " " + template(parts)) {
            case "GET /reports" -> list(request, response);
            case "GET /reports/{ref}" -> report(response, parts[2]);
            case "GET /reports/{ref}/files/{n}" -> file(response, parts[2], parts[4]);
            case "POST /reports/{ref}/status" -> decide(request, response, parts[2]);
            default -> ProblemWriter.write(response, 404, "Not found.", null);
        }
    }

    /**
     * The route a path matches: {@code /reports/{ref}/files/{n}} for {@code
     * /reports/3f2b8c1d/files/1}. Empty when a segment is empty, so {@code /reports/} names no
     * report.
     */
    private static String template(String... parts) {
        if (Arrays.stream(parts).skip(1).anyMatch(String::isEmpty)) {
            return "";
        }
        String[] template = parts.clone();
        if (template.length > 2) {
            template[2] = "{ref}";
        }
        if (template.length > 4) {
            template[4] = "{n}";
        }
        return String.join("/", template);
    }

    /**
     * Whether the header carries one of the tokens. Digests are compared in fixed time and every
     * token is checked, so timing says nothing about how much matched or which one.
     */
    private boolean authenticated(@Nullable String header) {
        Matcher m = BEARER.matcher(header == null ? "" : header);
        if (!m.matches()) {
            return false;
        }
        byte[] given = sha256(m.group(1));
        boolean found = false;
        for (byte[] digest : tokenDigests) {
            found |= MessageDigest.isEqual(digest, given);
        }
        return found;
    }

    private static byte[] sha256(String token) {
        try {
            return MessageDigest.getInstance("SHA-256")
                    .digest(token.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 is part of every Java runtime", e);
        }
    }

    private void list(HttpServletRequest request, HttpServletResponse response) throws IOException {
        String status = request.getParameter("status");
        if (status != null && !FeedbackStatus.isValid(status)) {
            invalid(response, "status", "Unknown status: " + status + ".");
            return;
        }
        String limitParam = request.getParameter("limit");
        int limit = limitParam == null ? DEFAULT_LIMIT : parsePositive(limitParam);
        if (limit < 1 || limit > 200) {
            invalid(response, "limit", "limit must be an integer between 1 and 200.");
            return;
        }
        List<Map<String, @Nullable Object>> views = new ArrayList<>();
        for (FeedbackReport report : store.list(status, limit)) {
            views.add(view(report));
        }
        json(response, views);
    }

    /** Digits as a number; -1 for anything else. */
    private static int parsePositive(String text) {
        return DIGITS.matcher(text).matches() ? Integer.parseInt(text) : -1;
    }

    private void report(HttpServletResponse response, String ref) throws IOException {
        Optional<FeedbackReport> report = store.find(ref);
        if (report.isEmpty()) {
            ProblemWriter.write(response, 404, REPORT_NOT_FOUND, null);
        } else {
            json(response, view(report.get()));
        }
    }

    private void file(HttpServletResponse response, String ref, String n) throws IOException {
        int index = parsePositive(n);
        if (index < 1) {
            ProblemWriter.write(response, 404, FILE_NOT_FOUND, null);
            return;
        }
        Optional<FeedbackReport> report = store.find(ref);
        if (report.isEmpty()) {
            ProblemWriter.write(response, 404, REPORT_NOT_FOUND, null);
            return;
        }
        List<StoredFile> stored = report.get().files();
        FileStore fileStore = files;
        Optional<byte[]> bytes =
                index > stored.size() || fileStore == null
                        ? Optional.empty()
                        : fileStore.read(stored.get(index - 1).key());
        if (bytes.isEmpty()) {
            ProblemWriter.write(response, 404, FILE_NOT_FOUND, null);
            return;
        }
        download(response, stored.get(index - 1), bytes.get());
    }

    /** Named after the last segment of our key ("1.png"): never the visitor's name or the key. */
    private static void download(HttpServletResponse response, StoredFile file, byte[] bytes)
            throws IOException {
        String key = file.key();
        String name = UNSAFE_NAME.matcher(key.substring(key.lastIndexOf('/') + 1)).replaceAll("");
        response.setHeader(
                "Content-Disposition",
                "attachment; filename=\"" + (name.isEmpty() ? "attachment" : name) + "\"");
        response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
        response.setHeader("Cache-Control", "private, no-store");
        response.setStatus(200);
        response.setContentType(file.contentType());
        response.setContentLength(bytes.length);
        response.getOutputStream().write(bytes);
    }

    /** The body is checked before the report is looked up, as in TypeScript and .NET. */
    private void decide(HttpServletRequest request, HttpServletResponse response, String ref)
            throws IOException {
        byte[] body = readBody(request);
        if (body.length > MAX_BODY) {
            ProblemWriter.write(response, 413, "The request body is too large.", null);
            return;
        }
        if (!(Json.parse(new String(body, StandardCharsets.UTF_8)).orElse(null)
                instanceof Map<?, ?> object)) {
            invalid(response, "body", "The body must be a JSON object.");
            return;
        }
        TriageDecision.Parsed parsed = TriageDecision.parse(object);
        if (parsed instanceof TriageDecision.Invalid(Map<String, List<String>> errors)) {
            ProblemWriter.write(response, 400, INVALID, errors);
            return;
        }
        TriageDecision decision = ((TriageDecision.Valid) parsed).decision();
        Optional<FeedbackReport> report = store.find(ref);
        if (report.isPresent()
                && store.setStatus(
                        report.get().id(),
                        decision.status(),
                        decision.resolution(),
                        decision.details())) {
            DecisionTelemetry.count(openTelemetry, decision.status(), decision.details().actor());
            response.setStatus(204);
        } else {
            ProblemWriter.write(response, 404, REPORT_NOT_FOUND, null);
        }
    }

    /** The body, or its first {@code MAX_BODY + 1} bytes when it is longer. */
    private static byte[] readBody(HttpServletRequest request) throws IOException {
        if (request.getContentLengthLong() > MAX_BODY) {
            return new byte[MAX_BODY + 1];
        }
        // because: the container owns the request stream and closes it.
        @SuppressWarnings("PMD.CloseResource")
        InputStream in = request.getInputStream();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int n;
        while (out.size() <= MAX_BODY && (n = in.read(buffer)) > 0) {
            out.write(buffer, 0, n);
        }
        return out.toByteArray();
    }

    private static void invalid(HttpServletResponse response, String field, String message)
            throws IOException {
        ProblemWriter.write(response, 400, INVALID, Map.of(field, List.of(message)));
    }

    private static void json(HttpServletResponse response, Object value) throws IOException {
        response.setStatus(200);
        response.setContentType("application/json; charset=utf-8");
        response.getWriter().write(Json.write(value));
    }

    /** A report as the API returns it: never the reply email, the reporter id or the file keys. */
    private static Map<String, @Nullable Object> view(FeedbackReport report) {
        Map<String, @Nullable Object> view = new LinkedHashMap<>();
        view.put("id", report.id().toString());
        view.put("shortRef", report.shortRef());
        view.put("category", report.category());
        view.put("message", report.message());
        view.put("page", report.page());
        view.put("status", report.status());
        view.put("resolution", report.resolution());
        view.put("createdAt", report.createdAt().toString());
        view.put("resolvedAt", report.resolvedAt() == null ? null : report.resolvedAt().toString());
        view.put("replyPossible", report.contactEmail() != null);
        view.put("userAgent", report.userAgent());
        List<Map<String, Object>> fileViews = new ArrayList<>();
        for (int i = 0; i < report.files().size(); i++) {
            StoredFile f = report.files().get(i);
            fileViews.add(Map.of("index", i + 1, "contentType", f.contentType(), "size", f.size()));
        }
        view.put("files", fileViews);
        return view;
    }

    /** Builds a {@link TriageServlet}. */
    public static final class Builder {
        private final TriageStore store;
        private @Nullable FileStore files;
        private @Nullable OpenTelemetry openTelemetry;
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
            tokenDigests.add(sha256(token));
            return this;
        }

        /**
         * Where it counts decisions ({@code earful.decisions}, docs/telemetry.md); without one,
         * {@code GlobalOpenTelemetry} as it is at each decision.
         */
        public Builder openTelemetry(OpenTelemetry openTelemetry) {
            this.openTelemetry = openTelemetry;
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
