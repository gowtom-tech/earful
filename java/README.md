# Earful for Java

The server side of Earful for the JVM: the same contract as the TypeScript and .NET servers
([docs/contract.md](../docs/contract.md)), the same database tables, the same triage API. Java 21,
Gradle, no framework required; Spring Boot 4 support is one module.

| Module | What it is |
|---|---|
| `earful-core` | The rules with no framework: validation, byte sniffing, the structural sanitizer, the submission service and its order, notifications, the notification queue, the rate limiter, report events (the outbox, `EventingStore`, `EventRelay`), and the adapter interfaces. In-memory adapters in `dev.earful.testing`. Depends only on JSpecify annotations and the OpenTelemetry API. |
| `earful-servlet` | `FeedbackServlet` (the endpoint) and `TriageServlet` (the triage API) for any Jakarta Servlet 6 container. Reads and bounds the body itself; its own multipart parser, no dependency. |
| `earful-spring-boot` | Spring Boot 4 auto-configuration: add it and a `FeedbackStore` bean, get `POST /api/feedback` (`earful.*` properties). On an older Spring Boot, register `FeedbackServlet` with a `ServletRegistrationBean` yourself. |
| `earful-postgres` | `PostgresFeedbackStore` over plain JDBC: the tables of `@earful-dev/postgres` and `Earful.PostgreSql`, the event outbox included, so the three can share one database. `schemaSql()` for your Flyway or Liquibase migrations. |
| `earful-sqlite` | `SqliteFeedbackStore` and `SqliteFileStore` over plain JDBC (bring `sqlite-jdbc`): shares the same schema as `@earful-dev/sqlite` and `Earful.Sqlite`, including the event outbox and `BLOB` file storage. |
| `earful-s3` | `S3FileStore` with your own AWS SDK v2 `S3Client` (S3, R2, MinIO, B2). |
| `earful-slack` | `SlackNotifier`: each report as a message in a Slack channel, through an incoming webhook. The JDK's HTTP client, no other dependency. |
| `earful-webhook` | `WebhookPublisher`: report events ([events](../docs/events.md)) POSTed to your endpoint, signed per Standard Webhooks; `StandardWebhooks.verify` for the receiving side. The JDK's HTTP client, no other dependency. |
| `contract-host` | The contract suite's host, for tests only. |

## Use it from Spring Boot

```java
@Bean
PostgresFeedbackStore feedbackStore(DataSource dataSource) {
    return new PostgresFeedbackStore(dataSource, "feedback.reports");
}

@Bean
S3FileStore feedbackFiles(S3Client s3) {
    return S3FileStore.builder(s3, "acme-feedback").build();
}
```

```properties
earful.path=/api/feedback
earful.app-name=Acme
earful.triage.tokens[0]=${FEEDBACK_TRIAGE_TOKEN}
# with earful-slack on the classpath:
earful.slack.webhook-url=${FEEDBACK_SLACK_WEBHOOK_URL}
```

The triage tokens and the Slack webhook URL are secrets: set them from your secret store, never in
code or a committed file.

Report events ([events](../docs/events.md), experimental) for work queues and agents: with
earful-webhook on the classpath,

```properties
earful.events.source=https://shop.example
earful.events.webhook.url=${TASKS_URL}
earful.events.webhook.secret=${TASKS_SECRET}
earful.events.webhook.name=tasks
```

Any `EventPublisher` bean counts too. With a publisher, the endpoint and the triage API write each
report's events in the store's outbox (a `PostgresFeedbackStore` or `SqliteFeedbackStore`; startup fails with a store that has
none), and an `EventRelay` delivers them in the background (`earful.events.relay.enabled=false` to
run `relayOnce()` from a scheduled job instead). Without Spring, wrap the store yourself:

```java
List<EventPublisher> publishers = List.of(WebhookPublisher.builder(tasksUrl, tasksSecret).name("tasks").build());
EventOptions options = EventOptions.builder("https://shop.example").build();
// Use this store everywhere: the service and triage (its setStatus writes status_changed events).
FeedbackStore store = EventingStore.wrap(postgresStore, publishers, options);
EventRelay relay = EventRelay.builder(postgresStore, publishers, options).build();
relay.start(); // relay.close() on shutdown
```

Other notifiers, a scanner, sanitizers and a human-check verifier are picked up when you define them as
beans. Define your own `FeedbackService` bean to take full control.

Telemetry: Earful's spans and metrics (the same names as TypeScript and .NET,
[docs/telemetry.md](../docs/telemetry.md)) go to your `OpenTelemetry` bean when there is one, else to
`GlobalOpenTelemetry` (the Java agent's, for example); without either they cost nothing. Without
Spring, each builder takes `.openTelemetry(...)`.

## Build and test

From this directory:

```sh
./gradlew build                 # compile with Error Prone and NullAway, PMD, formatting, Javadoc, unit tests
./gradlew build -Pearful.fast   # the same without Error Prone and PMD, while you iterate
./gradlew spotlessApply         # format (google-java-format, AOSP style)

docker compose -f ../docker-compose.test.yml up -d --wait postgres s3
./gradlew integrationTest       # the PostgreSQL and S3 stores against real services

./run-contract.sh               # the language-neutral contract suite against the Java contract host
```

`pnpm check` from the repository root runs these too (`java`, `java-integration`, `java-contract`).
The integration tests fail, never skip, when a service is missing.

## Rules worth knowing

- Every function at most complexity 15, no copy inside one module, analyzers clean:
  [docs/code-quality.md](../docs/code-quality.md). `scripts/agent-check` runs all of it.
- Behaviour shared with the other languages is fixed by files under [`contract/`](../contract): the
  sanitizer's golden files, limits, messages, events. Change them only together with the TypeScript
  and .NET implementations.
- Every store runs the same `TriageStoreContract` (in `earful-core`'s test fixtures); a new store
  extends it.
