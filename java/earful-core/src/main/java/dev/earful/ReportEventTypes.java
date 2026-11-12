package dev.earful;

/** The CloudEvents types Earful publishes (docs/events.md). */
public final class ReportEventTypes {
    /** A report was stored. */
    public static final String CREATED = "dev.earful.report.created.v1";

    /** A report's status changed. */
    public static final String STATUS_CHANGED = "dev.earful.report.status_changed.v1";

    private static final String SCHEMAS =
            "https://raw.githubusercontent.com/gowtom-tech/earful/main/contract/events/";

    private ReportEventTypes() {}

    /**
     * The JSON Schema URL of an event type: {@code
     * https://raw.githubusercontent.com/gowtom-tech/earful/main/contract/events/report.created.v1.schema.json}
     * and the like.
     *
     * @throws IllegalArgumentException for a type Earful does not publish
     */
    public static String schemaOf(String type) {
        String name =
                switch (type) {
                    case CREATED -> "report.created.v1";
                    case STATUS_CHANGED -> "report.status_changed.v1";
                    default ->
                            throw new IllegalArgumentException(
                                    "Earful publishes no event of type " + type);
                };
        return SCHEMAS + name + ".schema.json";
    }
}
