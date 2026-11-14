/**
 * What went wrong with a triage API response, as lines a person (or a model) can read: "token was
 * refused" for 401, "not found" for 404, otherwise the problem's title and one line per field error.
 */
export async function problemLines(res: Response): Promise<string[]> {
  if (res.status === 401) return ["token was refused"];
  if (res.status === 404) return ["not found"];
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/problem+json")) return [`HTTP ${res.status}`];
  try {
    const problem = JSON.parse(await res.text()) as { title?: string; errors?: Record<string, string[]> };
    const lines = [problem.title ?? `HTTP ${res.status}`];
    for (const [field, messages] of Object.entries(problem.errors ?? {})) {
      for (const message of messages) lines.push(`  ${field}: ${message}`);
    }
    return lines;
  } catch {
    return [`HTTP ${res.status}`];
  }
}
