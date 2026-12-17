/**
 * The TypeScript contract host (docs/contract.md, "The contract host"): the endpoint mounted four
 * ways over in-memory adapters, plus the inspection routes the suite reads. Test-only.
 */
import { createServer, type Server } from "node:http";
import {
  createFeedbackHandler,
  createTriageHandler,
  type FeedbackHandlerOptions,
  inlineDispatcher,
  renderText,
  TokenBucketRateLimiter,
} from "@earful-dev/core";
import { toNodeListener } from "@earful-dev/core/node";
import {
  FailingFileStore,
  FailingNotifier,
  FixedScanner,
  MemoryFeedbackStore,
  MemoryFileStore,
  RecordingNotifier,
  silentLogger,
} from "@earful-dev/core/testing";

export function createContractHost(): Server {
  const store = new MemoryFeedbackStore();
  const files = new MemoryFileStore();
  const recorder = new RecordingNotifier();
  const limited = new TokenBucketRateLimiter({ capacity: 2, refillPerSecond: 0 });

  const mount = (extra: Partial<FeedbackHandlerOptions>) =>
    toNodeListener(
      createFeedbackHandler({
        store,
        files,
        notifiers: [recorder],
        dispatcher: inlineDispatcher,
        logger: silentLogger,
        rateLimiter: new TokenBucketRateLimiter({ capacity: 10_000, refillPerSecond: 1000 }),
        ...extra,
      }),
    );

  const triageHandler = toNodeListener(createTriageHandler({ store, files, tokens: ["contract-token"], basePath: "/triage" }));

  const routes: Record<string, ReturnType<typeof mount>> = {
    "/feedback": mount({}),
    "/feedback-limited": mount({ rateLimiter: limited }),
    "/feedback-failing-files": mount({ files: new FailingFileStore() }),
    "/feedback-failing-notifier": mount({ notifiers: [new FailingNotifier()] }),
    "/feedback-infected": mount({ attachments: { scanner: new FixedScanner({ status: "infected", signature: "Contract-Test" }) } }),
    "/feedback-challenged": mount({
      challenge: { verify: async (t: string) => t === "pass" },
    }),
  };

  return createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://host").pathname;

    // Triage routes: /triage and /triage/...
    if (path === "/triage" || path.startsWith("/triage/")) {
      return triageHandler(req, res);
    }

    const route = routes[path];
    if (route) return route(req, res);

    if (req.method === "POST" && path === "/__contract/reset") {
      store.reports.clear();
      files.files.clear();
      recorder.notifications.length = 0;
      limited.reset();
      res.statusCode = 204;
      return res.end();
    }

    const match = /^\/__contract\/reports\/([^/]+)$/.exec(path);
    const report = match ? store.reports.get(decodeURIComponent(match[1] ?? "")) : undefined;
    if (req.method === "GET" && report) {
      const notifications = recorder.notifications
        .filter((n) => n.reportId === report.id)
        .map((n) => ({
          title: n.title,
          text: renderText(n),
          replyPossible: n.replyPossible,
          files: n.files.map((f) => ({ name: f.name, contentType: f.contentType, size: f.bytes.length })),
          filesNote: n.filesNote,
        }));
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ report, notifications }));
    }

    res.statusCode = 404;
    res.end();
  });
}
