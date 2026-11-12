package dev.earful.spring;

import java.util.ArrayList;
import java.util.List;
import org.jspecify.annotations.Nullable;
import org.springframework.boot.context.properties.ConfigurationProperties;

/** The {@code earful.*} properties. */
@ConfigurationProperties("earful")
public class EarfulProperties {
    /** Where the feedback endpoint is mounted. */
    private String path = "/api/feedback";

    /** Shown in notification titles: "Acme feedback: bug". */
    private @Nullable String appName;

    /** Store each report's User-Agent (off by default). */
    private boolean storeUserAgent;

    private final RateLimit rateLimit = new RateLimit();

    private final Triage triage = new Triage();

    private final Slack slack = new Slack();

    /** The built-in flood guard: one bucket for the whole endpoint. */
    public static class RateLimit {
        /** Turn the built-in limiter off (when a proxy or your own limiter does the job). */
        private boolean enabled = true;

        /** Requests allowed at once. */
        private double capacity = 10;

        /** Requests refilled per minute. */
        private double perMinute = 10;

        public boolean isEnabled() {
            return enabled;
        }

        public void setEnabled(boolean enabled) {
            this.enabled = enabled;
        }

        public double getCapacity() {
            return capacity;
        }

        public void setCapacity(double capacity) {
            this.capacity = capacity;
        }

        public double getPerMinute() {
            return perMinute;
        }

        public void setPerMinute(double perMinute) {
            this.perMinute = perMinute;
        }
    }

    /** The Slack notifier, added when earful-slack is on the classpath and a URL is set. */
    public static class Slack {
        /**
         * The channel's incoming webhook URL. A secret: anyone holding it can post to the channel,
         * so set it from your secret store, never in code.
         */
        private @Nullable String webhookUrl;

        public @Nullable String getWebhookUrl() {
            return webhookUrl;
        }

        public void setWebhookUrl(@Nullable String webhookUrl) {
            this.webhookUrl = webhookUrl;
        }
    }

    /** The triage API (docs/triage.md): mounted only when at least one token is set. */
    public static class Triage {
        /** Where the triage API is mounted. */
        private String path = "/api/feedback/triage";

        /**
         * Bearer tokens callers may use; secrets, so set them from your secret store, never in
         * code.
         */
        private List<String> tokens = new ArrayList<>();

        public String getPath() {
            return path;
        }

        public void setPath(String path) {
            this.path = path;
        }

        public List<String> getTokens() {
            return tokens;
        }

        public void setTokens(List<String> tokens) {
            this.tokens = new ArrayList<>(tokens);
        }
    }

    public String getPath() {
        return path;
    }

    public void setPath(String path) {
        this.path = path;
    }

    public @Nullable String getAppName() {
        return appName;
    }

    public void setAppName(@Nullable String appName) {
        this.appName = appName;
    }

    public boolean isStoreUserAgent() {
        return storeUserAgent;
    }

    public void setStoreUserAgent(boolean storeUserAgent) {
        this.storeUserAgent = storeUserAgent;
    }

    public RateLimit getRateLimit() {
        return rateLimit;
    }

    public Slack getSlack() {
        return slack;
    }

    public Triage getTriage() {
        return triage;
    }
}
