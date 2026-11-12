import { parseArgs } from "node:util";

/** What the command reads and writes: the process in bin.js, fakes in tests, your own in a script. */
export interface CliIo {
  env: Record<string, string | undefined>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
  stdout(line: string): void;
  stderr(line: string): void;
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
}

/** What the triage API returns for a list item or single report. */
interface ReportView {
  id: string;
  shortRef: string;
  category: string;
  message: string;
  page: string | null;
  status: string;
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
  replyPossible: boolean;
  userAgent: string | null;
  files: { index: number; contentType: string; size: number }[];
}

const CONTENT_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "video/webm": "webm",
  "video/mp4": "mp4",
};

/** Convert an ISO datetime to YYYY-MM-DD HH:MM. */
function formatDate(iso: string): string {
  const d = new Date(iso);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${day} ${h}:${min}`;
}

/** Print usage and return 2. */
function usage(io: CliIo): number {
  io.stderr(
    `Usage: earful <command> [options]     (needs EARFUL_URL and EARFUL_TOKEN)

  list [--status <s>] [--limit <n>] [--json]   reports, newest first
  show <ref> [--json]                          one report (id or 8-character short ref)
  file <ref> <n> [-o <path>]                   download the report's nth file
  set-status <ref> <status> [--resolution <r>] [--reason <t>] [--actor <a>] [--link rel=href]...
  reopen <ref> [--reason <t>]                  back to new, as person:$USER`,
  );
  return 2;
}

/** Parse a --link value "rel=href", return { rel, href } or null on error. */
function parseLink(raw: string): { rel: string; href: string } | null {
  const eq = raw.indexOf("=");
  if (eq < 1 || eq === raw.length - 1) return null;
  return { rel: raw.slice(0, eq), href: raw.slice(eq + 1) };
}

/** Call the API, handle problems → print to stderr and return 1. */
async function apiCall(
  url: string,
  path: string,
  method: string,
  body: unknown | undefined,
  auth: string,
  io: CliIo,
): Promise<Response | 1> {
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
  if (auth) headers.authorization = auth;
  const res = await io.fetch(`${url}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const ct = res.headers.get("content-type") ?? "";
    let title = "";
    let errors: Record<string, string[]> | undefined;

    if (ct.includes("application/problem+json")) {
      const text = await res.text();
      try {
        const p = JSON.parse(text) as { title: string; errors: Record<string, string[]> };
        title = p.title;
        errors = p.errors;
      } catch {
        title = `HTTP ${res.status}`;
      }
    } else {
      title = `HTTP ${res.status}`;
    }

    if (res.status === 401) {
      io.stderr("token was refused");
    } else if (res.status === 404) {
      io.stderr("not found");
    } else {
      io.stderr(title);
      if (errors) {
        for (const [field, msgs] of Object.entries(errors)) {
          for (const msg of msgs) {
            io.stderr(`  ${field}: ${msg}`);
          }
        }
      }
    }
    return 1;
  }
  return res;
}

/** Read a report via the API; on failure the problem is already printed. */
async function fetchReport(url: string, ref: string, auth: string, io: CliIo): Promise<ReportView | null> {
  const res = await apiCall(url, reportPath(ref), "GET", undefined, auth, io);
  return res === 1 ? null : ((await res.json()) as ReportView);
}

/** The report's path, its ref encoded so it can never reach another route. */
const reportPath = (ref: string) => `/reports/${encodeURIComponent(ref)}`;

/** A usage mistake (unknown option, missing value): print it and the usage, and answer 2. */
class UsageError extends Error {}

/** Runs one `earful` command; resolves to the exit code (0 done, 1 the API refused or failed, 2 usage). */
export async function run(argv: string[], rawIo: CliIo): Promise<number> {
  // Everything printed passes through printable(): reports hold visitor text, and a terminal acts on
  // the escape sequences in it (writing the clipboard, forging links, rewriting what is shown).
  const io: CliIo = { ...rawIo, stdout: (line) => rawIo.stdout(printable(line)), stderr: (line) => rawIo.stderr(printable(line)) };
  try {
    return await runCommand(argv, io);
  } catch (error) {
    // parseArgs throws a TypeError with a code for unknown options and missing values.
    if (error instanceof UsageError || (error instanceof TypeError && "code" in error)) {
      io.stderr(error.message);
      return usage(io);
    }
    const unreachable = unreachableReason(error);
    if (unreachable === null) throw error;
    io.stderr(`cannot reach ${rawIo.env.EARFUL_URL ?? "the server"}: ${unreachable}`);
    return 1;
  }
}

/** Why fetch could not reach the server (DNS, refused, reset, TLS), or null for any other error. */
function unreachableReason(error: unknown): string | null {
  if (!(error instanceof TypeError) || !("cause" in error)) return null;
  const cause = error.cause as { code?: unknown; message?: unknown } | undefined;
  if (typeof cause?.code === "string") return cause.code;
  return typeof cause?.message === "string" ? cause.message : error.message;
}

/**
 * Control characters (all but tab and newline), DEL, C1 controls, line and paragraph separators and
 * the bidirectional overrides, as visible `\u001b`-style text. Inside JSON output that is still a
 * valid string escape, so --json stays parseable.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const UNPRINTABLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;
/** The short ref that names a downloaded file: 8 hex digits, never a path the server's answer chose. */
function fileNameRef(ref: string, answered: string): string | null {
  const hex = /^[0-9a-f]{8}$/i;
  if (hex.test(ref)) return ref;
  return hex.test(answered) ? answered : null;
}

const printable = (line: string): string => line.replace(UNPRINTABLE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

async function runCommand(argv: string[], io: CliIo): Promise<number> {
  const env = io.env;
  const earfulUrl = env.EARFUL_URL?.replace(/\/+$/, "");
  const earfulToken = env.EARFUL_TOKEN;

  if (!earfulUrl) {
    io.stderr("EARFUL_URL is not set");
    return 2;
  }
  if (!earfulToken) {
    io.stderr("EARFUL_TOKEN is not set");
    return 2;
  }

  const auth = `Bearer ${earfulToken}`;

  if (argv.length === 0) return usage(io);

  const cmd = argv[0];
  const args = argv.slice(1);

  switch (cmd) {
    case "list": {
      const { values } = parseArgs({
        args,
        options: {
          status: { type: "string" },
          limit: { type: "string" },
          json: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });

      const params = new URLSearchParams();
      if (values.status) params.set("status", values.status as string);
      if (values.limit) params.set("limit", String(values.limit));

      const res = await apiCall(earfulUrl, `/reports?${params.toString()}`, "GET", undefined, auth, io);
      if (res === 1) return 1;
      const reports = (await res.json()) as ReportView[];

      if (values.json) {
        io.stdout(JSON.stringify(reports, null, 2));
      } else {
        for (const r of reports) {
          const firstLine = r.message.split("\n")[0] ?? "";
          const msg = firstLine.length > 70 ? firstLine.slice(0, 70) : firstLine;
          const statusPadded = r.status.padEnd(11);
          io.stdout(`${r.shortRef}  ${statusPadded}  ${r.category}  ${formatDate(r.createdAt)}  ${msg}`);
        }
      }
      return 0;
    }

    case "show": {
      const { values, positionals } = parseArgs({
        args,
        options: {
          json: { type: "boolean", default: false },
        },
        allowPositionals: true,
      });

      if (positionals.length < 1) throw new UsageError("show: missing arguments");
      const ref = positionals[0] as string;

      const report = await fetchReport(earfulUrl, ref, auth, io);
      if (!report) return 1;

      if (values.json) {
        io.stdout(JSON.stringify(report, null, 2));
        return 0;
      }

      io.stdout(`id: ${report.id}`);
      io.stdout(`status: ${report.status}`);
      io.stdout(`resolution: ${report.resolution ?? "-"}`);
      io.stdout(`category: ${report.category}`);
      io.stdout(`page: ${report.page ?? "-"}`);
      io.stdout(`created: ${formatDate(report.createdAt)}`);
      io.stdout(`resolved: ${report.resolvedAt ? formatDate(report.resolvedAt) : "-"}`);
      io.stdout(`reply possible: ${report.replyPossible ? "yes" : "no"}`);
      for (const f of report.files) {
        io.stdout(`files: ${f.index}. ${f.contentType} (${f.size} bytes)`);
      }
      io.stdout("");
      io.stdout(report.message);
      return 0;
    }

    case "file": {
      const { values, positionals } = parseArgs({
        args,
        options: {
          o: { type: "string" },
        },
        allowPositionals: true,
      });

      if (positionals.length < 2) throw new UsageError("file: missing arguments");
      const ref = positionals[0] as string;
      if (!/^[1-9][0-9]*$/.test(positionals[1] ?? ""))
        throw new UsageError(`file: <n> is a file's position, 1 or more; got "${positionals[1]}"`);
      const fileIndex = Number(positionals[1]);
      const outFile = values.o as string | undefined;

      // Fetch the report first to get shortRef and file info
      const report = await fetchReport(earfulUrl, ref, auth, io);
      if (!report) return 1;

      const shortRef = fileNameRef(ref, report.shortRef);

      // Fetch the file
      const fileRes = await apiCall(earfulUrl, `${reportPath(ref)}/files/${fileIndex}`, "GET", undefined, auth, io);
      if (fileRes === 1) return 1;
      const bytes = new Uint8Array(await fileRes.arrayBuffer());

      // Determine extension
      const fileEntry = report.files.find((f) => f.index === fileIndex);
      const ext = fileEntry ? (CONTENT_EXT[fileEntry.contentType] ?? "bin") : "bin";

      const path = outFile ?? `${shortRef}-${fileIndex}.${ext}`;
      if (!outFile && shortRef === null) {
        io.stderr("the server answered with a malformed short ref; pass -o <path>");
        return 1;
      }
      await io.writeFile(path, bytes);
      io.stdout(path);
      return 0;
    }

    case "set-status": {
      const { values, positionals } = parseArgs({
        args,
        options: {
          resolution: { type: "string" },
          reason: { type: "string" },
          actor: { type: "string" },
          link: { type: "string", multiple: true, default: [] },
        },
        allowPositionals: true,
      });

      if (positionals.length < 2) throw new UsageError("set-status: missing arguments");
      const ref = positionals[0] as string;
      const status = positionals[1] as string;

      // Parse links
      const links: { rel: string; href: string }[] = [];
      const rawLinks = values.link as string[];
      for (const raw of rawLinks) {
        const parsed = parseLink(raw);
        if (!parsed) {
          io.stderr(`usage: --link must be rel=href, got "${raw}"`);
          return 2;
        }
        links.push(parsed);
      }

      const body: Record<string, unknown> = { status };
      if (values.resolution !== undefined) body.resolution = values.resolution;
      if (values.reason !== undefined) body.reason = values.reason;
      if (values.actor !== undefined) body.actor = values.actor;
      if (links.length > 0) body.links = links;

      const setStatusRes = await apiCall(earfulUrl, `${reportPath(ref)}/status`, "POST", body, auth, io);
      if (setStatusRes === 1) return 1;
      return 0;
    }

    case "reopen": {
      const { values, positionals } = parseArgs({
        args,
        options: {
          reason: { type: "string" },
        },
        allowPositionals: true,
      });

      if (positionals.length < 1) throw new UsageError("reopen: missing arguments");
      const ref = positionals[0] as string;
      const user = env.USER ?? env.USERNAME ?? "unknown";

      const body: Record<string, unknown> = { status: "new" };
      if (values.reason !== undefined) body.reason = values.reason;
      body.actor = `person:${user}`;

      const reopenRes = await apiCall(earfulUrl, `${reportPath(ref)}/status`, "POST", body, auth, io);
      if (reopenRes === 1) return 1;
      return 0;
    }

    default: {
      io.stderr(`Unknown command: ${cmd}`);
      return usage(io);
    }
  }
}
