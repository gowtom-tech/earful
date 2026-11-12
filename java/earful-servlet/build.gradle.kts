// The feedback endpoint as a jakarta.servlet servlet: any servlet container (Spring Boot, Tomcat,
// Jetty, Undertow) can host it. Reads and bounds the body itself, so it does not depend on the
// container's multipart settings.
description = "Earful servlet: the feedback endpoint for any Jakarta Servlet 6 container"

dependencies {
    "api"(project(":earful-core"))
    "compileOnly"(libs.jakarta.servlet.api)
    "testImplementation"(libs.jakarta.servlet.api)
    "testImplementation"(testFixtures(project(":earful-core")))
}

// The servlet tests run it in a real embedded Tomcat, from the Spring Boot BOM's version.
dependencies {
    "testImplementation"(platform(libs.spring.boot.bom))
    "testImplementation"("org.apache.tomcat.embed:tomcat-embed-core")
}
