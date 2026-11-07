/**
 * Where the adapter integration tests find their services. Defaults match docker-compose.test.yml;
 * override with the environment variables. These tests fail (never skip) when a service is missing.
 */
export const services = {
  postgresUrl: process.env.FEEDBACK_RELAY_POSTGRES_URL ?? "postgres://postgres:feedback@localhost:54329/feedback",
  mongoUrl: process.env.FEEDBACK_RELAY_MONGO_URL ?? "mongodb://localhost:27217",
  azuriteBlobUrl: process.env.FEEDBACK_RELAY_AZURITE_BLOB_URL ?? "http://127.0.0.1:10200/devstoreaccount1",
  s3Endpoint: process.env.FEEDBACK_RELAY_S3_ENDPOINT ?? "http://127.0.0.1:9200",
};

/** A name no other test run uses. */
export const uniqueName = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
