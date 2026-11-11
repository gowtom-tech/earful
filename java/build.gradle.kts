// Conventions every module shares: Java 21, warnings as errors, JUnit 5, one formatter.
plugins {
    alias(libs.plugins.spotless) apply false
}

val earfulVersion = providers.fileContents(layout.projectDirectory.file("version.txt")).asText.map { it.trim() }

subprojects {
    apply(plugin = "java-library")
    apply(plugin = "com.diffplug.spotless")

    group = "dev.earful"
    version = earfulVersion.get()

    repositories { mavenCentral() }

    extensions.configure<JavaPluginExtension> {
        toolchain { languageVersion = JavaLanguageVersion.of(21) }
        withSourcesJar()
        withJavadocJar()
    }

    tasks.withType<JavaCompile>().configureEach {
        options.encoding = "UTF-8"
        options.release = 21
        options.compilerArgs.addAll(listOf("-Xlint:all", "-Werror", "-parameters"))
    }

    tasks.withType<Javadoc>().configureEach {
        (options as StandardJavadocDocletOptions).addBooleanOption("Xdoclint:all,-missing", true)
    }

    val libs = rootProject.extensions.getByType<VersionCatalogsExtension>().named("libs")
    dependencies {
        "compileOnlyApi"(libs.findLibrary("jspecify").get())
        "testImplementation"(platform(libs.findLibrary("junit-bom").get()))
        "testImplementation"(libs.findLibrary("junit-jupiter").get())
        "testImplementation"("org.junit.jupiter:junit-jupiter-params")
        "testImplementation"(libs.findLibrary("assertj").get())
        "testImplementation"(libs.findLibrary("jackson-databind").get())
        "testRuntimeOnly"(libs.findLibrary("junit-launcher").get())
    }

    tasks.withType<Test>().configureEach {
        useJUnitPlatform()
        // The language-neutral contract (limits, messages, sanitizer goldens) the tests read.
        systemProperty("earful.contract", rootProject.file("../contract").absolutePath)
        testLogging {
            events("failed")
            exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
        }
    }

    extensions.configure<com.diffplug.gradle.spotless.SpotlessExtension> {
        java {
            googleJavaFormat(libs.findVersion("google-java-format").get().requiredVersion).aosp()
            removeUnusedImports()
            trimTrailingWhitespace()
            endWithNewline()
        }
    }
}
