import { createTriageHandler } from "@earful-dev/core";
import { ensureEarfulSchema, files, store } from "@/lib/earful";

const token = process.env.EARFUL_TRIAGE_TOKEN;
const handler = token ? createTriageHandler({ store, files, tokens: [token], basePath: "/api/feedback/triage" }) : null;

async function handle(request: Request): Promise<Response> {
  if (!handler) return new Response("EARFUL_TRIAGE_TOKEN is not configured", { status: 503 });
  await ensureEarfulSchema();
  return handler(request);
}

export const GET = handle;
export const POST = handle;
