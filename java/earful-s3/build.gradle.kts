// Files in an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Backblaze B2) through the
// application's own AWS SDK v2 S3Client: the SDK is compile-only, so no version is forced on it.
description = "Earful S3 file store: attachments in your own private bucket"

dependencies {
    "api"(project(":earful-core"))
    "compileOnlyApi"(platform(libs.aws.sdk.bom))
    "compileOnlyApi"("software.amazon.awssdk:s3")
    "testImplementation"(platform(libs.aws.sdk.bom))
    "testImplementation"("software.amazon.awssdk:s3")
}

// The tests need the S3 emulator from ../docker-compose.test.yml (port 9200); they fail, never skip,
// when it is missing. EARFUL_S3 points them elsewhere.

// These tests need a service from ../docker-compose.test.yml, so they are not part of `test` (and of
// `./gradlew build`, which then works on a fresh clone without Docker): run `./gradlew integrationTest`.
val testSources = the<SourceSetContainer>()["test"]
tasks.named<Test>("test") { exclude("**/*") }
tasks.register<Test>("integrationTest") {
    description = "Runs the tests that need docker-compose.test.yml services."
    group = "verification"
    testClassesDirs = testSources.output.classesDirs
    classpath = testSources.runtimeClasspath
    useJUnitPlatform()
}

