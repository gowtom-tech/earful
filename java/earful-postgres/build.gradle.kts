// Reports in PostgreSQL over plain JDBC: the same tables as @earful/postgres and Earful.PostgreSql,
// so a TypeScript, .NET and Java server can share one database. No driver dependency: the
// application brings its own (org.postgresql:postgresql) and its DataSource.
description = "Earful PostgreSQL store: reports in your own database, shared with the other implementations"

dependencies {
    "api"(project(":earful-core"))
    "testImplementation"(testFixtures(project(":earful-core")))
    "testImplementation"(libs.postgresql)
}

// The tests need the database from ../docker-compose.test.yml (port 54329); they fail, never skip,
// when it is missing. EARFUL_POSTGRES_JDBC points them elsewhere.
