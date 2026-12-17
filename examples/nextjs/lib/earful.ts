import { PostgresFeedbackStore, PostgresFileStore } from "@earful-dev/postgres";
import { SlackNotifier } from "@earful-dev/slack";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const store = new PostgresFeedbackStore(pool);
export const files = new PostgresFileStore(pool);

export const notifiers = [
  new SlackNotifier({
    botToken: process.env.SLACK_BOT_TOKEN,
    channelId: process.env.SLACK_CHANNEL_ID,
    webhookUrl: process.env.SLACK_WEBHOOK_URL,
  }),
];

let schemaReady: Promise<void> | null = null;

/** Runs idempotent DDL once per process (in production, prefer SQL migrations using `store.schemaSql()`). */
export function ensureEarfulSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = Promise.all([store.ensureSchema(), files.ensureSchema()]).then(() => undefined);
  }
  return schemaReady;
}
