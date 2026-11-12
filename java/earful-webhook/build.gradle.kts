// Sends report events to an HTTP endpoint, signed per Standard Webhooks, with the JDK's own HTTP
// client: no dependency beyond earful-core.
description = "Earful webhook publisher: report events POSTed to your endpoint, signed per Standard Webhooks"

dependencies {
    "api"(project(":earful-core"))
}
dependencies {
    // MemoryFeedbackStore and a clock to move by hand, for the test with the relay.
    "testImplementation"(testFixtures(project(":earful-core")))
}
