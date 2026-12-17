"use client";

import { Earful } from "@earful-dev/react";
import { createDiagnosticsCollector } from "@earful-dev/widget/diagnostics";
import { useEffect, useMemo } from "react";

/**
 * Mounts `<Earful />` with opt-in browser error & failed-fetch diagnostics (scrubbed of query
 * strings, tokens, and emails). Remove the `collector` lines if you want text/screenshots only.
 */
export function FeedbackWidget() {
  const collector = useMemo(() => createDiagnosticsCollector({ maxEntries: 10 }), []);
  useEffect(() => collector.install(), [collector]);
  const fetcher = useMemo(() => collector.wrapFetcher(), [collector]);
  return <Earful endpoint="/api/feedback" fetcher={fetcher} />;
}
