// The contract's rules with no framework: validation, sniffing, the structural sanitizer, the
// ordering of a submission, notifications and the abstractions adapters implement.
description = "Earful core: the feedback contract's rules for any JVM framework"

// The behaviour every store must have (TriageStoreContract), for store modules to run against theirs.
apply(plugin = "java-test-fixtures")

dependencies {
    "testFixturesApi"(platform(libs.junit.bom))
    "testFixturesApi"(libs.junit.jupiter)
    "testFixturesApi"(libs.assertj)
}
