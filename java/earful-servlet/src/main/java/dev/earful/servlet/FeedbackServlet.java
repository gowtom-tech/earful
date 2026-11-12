package dev.earful.servlet;

import dev.earful.FeedbackService;
import dev.earful.RateLimiter;
import dev.earful.SubmissionContext;
import dev.earful.TokenBucketRateLimiter;
import jakarta.servlet.http.HttpServlet;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * The feedback endpoint (docs/contract.md): {@code POST} with multipart/form-data or JSON, answered
 * 202 with the report id, or problem details (400, 413, 415, 429). Every response is marked
 * nosniff. Reads the body itself, bounded by {@code maxRequestBytes}, so it does not depend on the
 * servlet container's multipart settings. Mount it at any path.
 */
public final class FeedbackServlet extends HttpServlet {
    private static final long serialVersionUID = 1L;

    private final transient FeedbackService service;
    private final transient @Nullable RateLimiter rateLimiter;
    private final transient Function<HttpServletRequest, String> clientKey;
    private final transient Function<HttpServletRequest, SubmissionContext> identify;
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
    protected void doPost(HttpServletRequest request, HttpServletResponse response)
            throws IOException {
        throw new UnsupportedOperationException(
                "not implemented yet ("
                        + service.limits().maxRequestBytes()
                        + ", "
                        + java.util.Objects.hash(rateLimiter, clientKey, identify, storeUserAgent)
                        + ")");
    }

    /** Builds a {@link FeedbackServlet}. */
    public static final class Builder {
        private final FeedbackService service;
        private @Nullable RateLimiter rateLimiter = new TokenBucketRateLimiter();
        private Function<HttpServletRequest, String> clientKey = request -> "endpoint";
        private Function<HttpServletRequest, SubmissionContext> identify =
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
        public Builder clientKey(Function<HttpServletRequest, String> clientKey) {
            this.clientKey = clientKey;
            return this;
        }

        /** The reporter's id and label from the host's own session; never read from the body. */
        public Builder identify(Function<HttpServletRequest, SubmissionContext> identify) {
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
