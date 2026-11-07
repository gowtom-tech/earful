"use client";

import {
  type Category,
  DEFAULT_CATEGORIES,
  DEFAULT_STRINGS,
  defineFeedbackRelay,
  type FeedbackRelayElement,
  openFeedback,
  SENT_EVENT,
  type WidgetStrings,
} from "@feedback-relay/widget";
import { createElement, useEffect, useRef } from "react";

export interface FeedbackRelayProps {
  /** Where reports go, e.g. "/api/feedback". */
  endpoint: string;
  /** The page to report; defaults to location.pathname when the report is sent. */
  page?: string;
  /** Hide the screenshot and record buttons. */
  disableCapture?: boolean;
  maxRecordingSeconds?: number;
  /** Reword or translate any visible text. */
  strings?: Partial<WidgetStrings>;
  categories?: readonly Category[];
  /** Extra fetch options, e.g. `{ headers: { "x-csrf-token": token } }`. */
  requestInit?: RequestInit;
  /** Called with the report id after the server accepted it. */
  onSent?: (id: string | null) => void;
  /** Styling hooks: CSS custom properties such as `--fr-accent` go here. */
  style?: Record<string, string>;
  className?: string;
}

/**
 * The feedback tab and form, as a React component. Render it once, near the root of the layout.
 * In Next.js, put it in the root layout; it is a client component.
 */
export function FeedbackRelay({
  endpoint,
  page,
  disableCapture,
  maxRecordingSeconds,
  strings,
  categories,
  requestInit,
  onSent,
  style,
  className,
}: FeedbackRelayProps) {
  const ref = useRef<FeedbackRelayElement>(null);
  const onSentRef = useRef(onSent);
  onSentRef.current = onSent;

  // Registered in an effect, so server rendering only ever emits the inert tag.
  useEffect(() => defineFeedbackRelay(), []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.strings = { ...DEFAULT_STRINGS, ...strings };
    el.categories = categories ?? DEFAULT_CATEGORIES;
    el.requestInit = requestInit ?? {};
  }, [strings, categories, requestInit]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const listener = (event: Event) => onSentRef.current?.((event as CustomEvent<{ id: string | null }>).detail.id);
    el.addEventListener(SENT_EVENT, listener);
    return () => el.removeEventListener(SENT_EVENT, listener);
  }, []);

  return createElement("feedback-relay", {
    ref,
    endpoint,
    page,
    capture: disableCapture ? "off" : undefined,
    "max-recording-seconds": maxRecordingSeconds,
    style,
    className,
  });
}

/** Opens the widget from any component: `const open = useOpenFeedback(); <button onClick={open}>`. */
export function useOpenFeedback(): () => void {
  return openFeedback;
}

export { openFeedback };
