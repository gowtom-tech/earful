/**
 * Where the adapter integration tests find their services. Defaults match docker-compose.test.yml;
 * override with the environment variables. These tests fail (never skip) when a service is missing.
 */
export const services = {
  postgresUrl: process.env.EARFUL_POSTGRES_URL ?? "postgres://postgres:feedback@localhost:54329/feedback",
  mongoUrl: process.env.EARFUL_MONGO_URL ?? "mongodb://localhost:27217",
  /** MongoDB 4.2: the wire version (8) Azure Cosmos DB for MongoDB speaks. */
  mongo42Url: process.env.EARFUL_MONGO42_URL ?? "mongodb://localhost:27242",
  azuriteBlobUrl: process.env.EARFUL_AZURITE_BLOB_URL ?? "http://127.0.0.1:10200/devstoreaccount1",
  s3Endpoint: process.env.EARFUL_S3_ENDPOINT ?? "http://127.0.0.1:9200",
  clamavHost: process.env.EARFUL_CLAMAV_HOST ?? "127.0.0.1",
  clamavPort: Number(process.env.EARFUL_CLAMAV_PORT ?? 33310),
};

/** A name no other test run uses. */
export const uniqueName = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
