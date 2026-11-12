// Spring Boot auto-configuration: with this module and a FeedbackStore bean, a servlet web app gets
// the feedback endpoint (and, with tokens, the triage API) mounted from application properties.
// Built and tested against Spring Boot 4.1 (3.5 left open source support on 2026-06-30). On an
// older Spring Boot, register earful-servlet's FeedbackServlet with a ServletRegistrationBean instead.
description = "Earful for Spring Boot: the feedback endpoint mounted by auto-configuration"

dependencies {
    "api"(project(":earful-servlet"))
    "implementation"(platform(libs.spring.boot.bom))
    "api"("org.springframework.boot:spring-boot-autoconfigure")
    "compileOnly"(libs.jakarta.servlet.api)
    // Optional: earful.slack.webhook-url adds the Slack notifier when earful-slack is on the classpath.
    "compileOnly"(project(":earful-slack"))
    "testImplementation"(project(":earful-slack"))
    // Optional: earful.events.webhook.url adds a webhook event publisher when earful-webhook is on the classpath.
    "compileOnly"(project(":earful-webhook"))
    "testImplementation"(project(":earful-webhook"))
    "testImplementation"(testFixtures(project(":earful-core")))
    "testImplementation"(platform(libs.spring.boot.bom))
    "testImplementation"("org.springframework.boot:spring-boot-starter-web")
    "testImplementation"("org.springframework.boot:spring-boot-starter-test")
}
