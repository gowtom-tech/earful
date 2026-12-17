import { createFeedbackHandler, scheduledDispatcher } from "@earful-dev/core";
import { after } from "next/server";
import { ensureEarfulSchema, files, notifiers, store } from "@/lib/earful";

const handler = createFeedbackHandler({
  appName: "Acme",
  store,
  files,
  notifiers,
  dispatcher: scheduledDispatcher((task) => after(task)),
});

export async function POST(request: Request): Promise<Response> {
  await ensureEarfulSchema();
  return handler(request);
}
