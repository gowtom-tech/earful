// The Java contract host (docs/contract.md, "The contract host"): FeedbackServlet mounted the ways the
// contract suite expects, with in-memory storage and the inspection routes. Not published.
plugins {
    alias(libs.plugins.spring.boot)
}

description = "Earful contract host for Java (tests only)"

dependencies {
    "implementation"(platform(libs.spring.boot.bom))
    "implementation"(project(":earful-servlet"))
    "implementation"("org.springframework.boot:spring-boot-starter-web")
}

tasks.named<Jar>("jar") { enabled = false }
tasks.withType<Javadoc>().configureEach { enabled = false }
