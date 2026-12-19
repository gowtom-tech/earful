// Reports and attachments in SQLite over plain JDBC: the same tables as @earful-dev/sqlite and
// Earful.Sqlite, so a TypeScript, .NET and Java server can share one database file. No driver
// dependency: the application brings its own (org.xerial:sqlite-jdbc) and its DataSource.
description = "Earful SQLite store: reports, outbox and files in a SQLite database"

dependencies {
    "api"(project(":earful-core"))
    "testImplementation"(testFixtures(project(":earful-core")))
    "testImplementation"(libs.sqlite.jdbc)
}
