package dev.earful.servlet;

import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/** RFC 9457 problem details, as the TypeScript and .NET servers write them. */
final class ProblemWriter {
    private static final Map<Integer, String> TYPES =
            Map.of(
                    400, "https://tools.ietf.org/html/rfc9110#section-15.5.1",
                    401, "https://tools.ietf.org/html/rfc9110#section-15.5.2",
                    404, "https://tools.ietf.org/html/rfc9110#section-15.5.5",
                    413, "https://tools.ietf.org/html/rfc9110#section-15.5.14",
                    415, "https://tools.ietf.org/html/rfc9110#section-15.5.16",
                    429, "https://tools.ietf.org/html/rfc6585#section-4");

    private static final String SERVER_ERROR = "https://tools.ietf.org/html/rfc9110#section-15.6.1";

    private ProblemWriter() {}

    /**
     * Writes {@code {"type", "title", "status", "errors"?}} as {@code application/problem+json}.
     *
     * @param errors messages per field; null leaves {@code errors} out
     */
    static void write(
            HttpServletResponse response,
            int status,
            String title,
            @Nullable Map<String, List<String>> errors)
            throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("type", TYPES.getOrDefault(status, SERVER_ERROR));
        body.put("title", title);
        body.put("status", status);
        if (errors != null) {
            body.put("errors", errors);
        }
        response.setStatus(status);
        response.setContentType("application/problem+json; charset=utf-8");
        response.getWriter().write(Json.write(body));
    }
}
