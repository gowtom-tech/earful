// Posts each report to a Slack channel through an incoming webhook, with the JDK's own HTTP client:
// no dependency beyond earful-core.
description = "Earful Slack notifier: each report as a message in your Slack channel"

dependencies {
    "api"(project(":earful-core"))
    "testImplementation"(libs.jackson.databind)
}
