// The contract's rules with no framework: validation, sniffing, the structural sanitizer, the
// ordering of a submission, notifications and the abstractions adapters implement.
description = "Earful core: the feedback contract's rules for any JVM framework"

// The behaviour every store must have (TriageStoreContract), for store modules to run against theirs.
apply(plugin = "java-test-fixtures")

dependencies {
    // Earful's own spans and metrics (docs/telemetry.md): the API only, a no-op until the app
    // registers an OpenTelemetry SDK (or runs the Java agent).
    "api"(libs.opentelemetry.api)
    // TelemetryCapture: an SDK with in-memory exporters, for every module's telemetry tests.
    "testFixturesApi"(libs.opentelemetry.sdk.testing)
    "testFixturesApi"(platform(libs.junit.bom))
    "testFixturesApi"(libs.junit.jupiter)
    "testFixturesApi"(libs.assertj)
}
