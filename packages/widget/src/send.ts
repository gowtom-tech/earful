/** The report the widget sends (contract v1). */
export interface Report {
  category: string;
  message: string;
  contactEmail?: string;
  page?: string;
  /** The honeypot: only a bot fills it (docs/spam.md). */
  website?: string;
  /** A human-check token from the app's `challenge` (e.g. Cloudflare Turnstile). */
  challengeToken?: string;
}

export interface SendResult {
  ok: boolean;
  /** 0 when the request never got an answer. */
  status: number;
  id: string | null;
  /** The server's first reason on a 400, in its words. */
  problem: string | null;
}

/**
 * Sends a report: JSON without files, multipart with them. Never throws. No retries: a retried
 * upload could arrive twice.
 */
export async function sendReport(
  endpoint: string,
  report: Report,
  files: readonly File[],
  fetcher: typeof fetch = globalThis.fetch,
  init: RequestInit = {},
): Promise<SendResult> {
  let body: BodyInit;
  const headers = new Headers(init.headers);
  if (files.length === 0) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(report);
  } else {
    const form = new FormData();
    for (const [key, value] of Object.entries(report)) if (typeof value === "string" && value !== "") form.append(key, value);
    for (const file of files) form.append("files", file, file.name);
    body = form;
  }
  try {
    const res = await fetcher(endpoint, { credentials: "same-origin", ...init, method: "POST", headers, body });
    const data = (await res.json().catch(() => null)) as { id?: string; errors?: Record<string, string[]> } | null;
    const problem = data?.errors ? (Object.values(data.errors).flat()[0] ?? null) : null;
    return { ok: res.ok, status: res.status, id: res.ok ? (data?.id ?? null) : null, problem };
  } catch {
    return { ok: false, status: 0, id: null, problem: null };
  }
}
