// Conventions every module shares: Java 21, warnings as errors, JUnit 5, one formatter.
plugins {
    alias(libs.plugins.spotless) apply false
    alias(libs.plugins.errorprone) apply false
    alias(libs.plugins.spring.boot) apply false
}

val earfulVersion = providers.fileContents(layout.projectDirectory.file("version.txt")).asText.map { it.trim() }

subprojects {
    apply(plugin = "java-library")
    apply(plugin = "com.diffplug.spotless")
    apply(plugin = "net.ltgt.errorprone")
    apply(plugin = "pmd")
    apply(plugin = "jacoco")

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

    // Error Prone's bug patterns, and NullAway: every type in a @NullMarked package is non-null
    // unless marked @Nullable (JSpecify), checked at compile time. Tests are checked for bugs, not nulls.
    // -Pearful.fast skips Error Prone and PMD for a quick local loop; CI and `./gradlew build` never set it.
    val fast = providers.gradleProperty("earful.fast").isPresent
    tasks.withType<Pmd>().configureEach { enabled = !fast }

    tasks.withType<JavaCompile>().configureEach {
        val errorprone = (options as ExtensionAware).extensions.getByType<net.ltgt.gradle.errorprone.ErrorProneOptions>()
        errorprone.enabled.set(!fast)
        errorprone.disableWarningsInGeneratedCode = true
        errorprone.error("NullAway")
        // because: files (up to 10 MiB) travel as byte[] in records without defensive copies, on
        // purpose; those records override equals, hashCode and toString to compare by content.
        errorprone.disable("ArrayRecordComponent")
        // because: code here is specified by tests against stubs that throw until written; the
        // suggestion (annotate with @DoNotCall) is wrong for every one of them.
        errorprone.disable("DoNotCallSuggester")
        errorprone.option("NullAway:OnlyNullMarked", "true")
        errorprone.option("NullAway:JSpecifyMode", "true")
        if (name.contains("Test")) {
            errorprone.disable("NullAway")
        }
    }

    // PMD: complexity limits (docs/code-quality.md) and the rules in config/pmd.xml. Violations fail the build.
    extensions.configure<PmdExtension> {
        toolVersion = rootProject.extensions.getByType<VersionCatalogsExtension>().named("libs").findVersion("pmd").get().requiredVersion
        ruleSetFiles = files(rootProject.file("config/pmd.xml"))
        ruleSets = listOf()
        isConsoleOutput = true
        isIgnoreFailures = false
    }
    tasks.named("pmdTest") { enabled = false }

    tasks.withType<Javadoc>().configureEach {
        (options as StandardJavadocDocletOptions).addBooleanOption("Xdoclint:all,-missing", true)
    }

    val libs = rootProject.extensions.getByType<VersionCatalogsExtension>().named("libs")
    dependencies {
        "compileOnlyApi"(libs.findLibrary("jspecify").get())
        "errorprone"(libs.findLibrary("errorprone-core").get())
        "errorprone"(libs.findLibrary("nullaway").get())
        "testImplementation"(platform(libs.findLibrary("junit-bom").get()))
        "testImplementation"(libs.findLibrary("junit-jupiter").get())
        "testImplementation"("org.junit.jupiter:junit-jupiter-params")
        "testImplementation"(libs.findLibrary("assertj").get())
        "testImplementation"(libs.findLibrary("jackson-databind").get())
        "testRuntimeOnly"(libs.findLibrary("junit-launcher").get())
    }

    tasks.withType<Test>().configureEach {
        useJUnitPlatform()
        // A module whose `test` excludes everything (integration tests live in `integrationTest`).
        filter { isFailOnNoMatchingTests = false }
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
