"use client";

import {
  CAPTURE_EVENT,
  type Category,
  CLOSE_EVENT,
  DEFAULT_CATEGORIES,
  DEFAULT_LIMITS,
  DEFAULT_STRINGS,
  defineEarful,
  type EarfulElement,
  type Limits,
  openFeedback,
  SENT_EVENT,
  type WidgetStrings,
} from "@earful-dev/widget";
import { createElement, useEffect, useRef } from "react";

export interface EarfulProps {
  /** Where reports go, e.g. "/api/feedback". */
  endpoint: string;
  /** The page to report; defaults to location.pathname when the report is sent. */
  page?: string;
  /** Hide the screenshot and record buttons. */
  disableCapture?: boolean;
  maxRecordingSeconds?: number;
  /** Centre the form over a backdrop that closes it when clicked. */
  modal?: boolean;
  /** Reword or translate any visible text. */
  strings?: Partial<WidgetStrings>;
  categories?: readonly Category[];
  /**
   * Limits the widget checks before sending, over the contract's defaults. Keep them no higher
   * than the server's; lower them when a proxy caps request bodies (Vercel at 4.5 MB, for
   * example), so visitors are told before sending rather than refused after.
   */
  limits?: Partial<Limits>;
  /** Extra fetch options, e.g. `{ headers: { "x-csrf-token": token } }`. */
  requestInit?: RequestInit;
  /**
   * Replaces `fetch` for sending, e.g. to route reports with files to another origin or through
   * the host's own API client. It must return a Response whose body is still unread.
   */
  fetcher?: typeof fetch;
  /**
   * An optional human check (docs/spam.md): returns a fresh token before each send, e.g. from an
   * invisible Cloudflare Turnstile widget. A throw or an empty token sends without one.
   */
  challenge?: () => Promise<string | null | undefined>;
  /** Called with the report id after the server accepted it. */
  onSent?: (id: string | null) => void;
  /**
   * Called when a screen capture starts ("screenshot" or "recording") and ends ("none"). If your
   * app stops rendering <Earful> on some routes, keep rendering it until "none", or a recording in
   * progress is lost.
   */
  onCaptureChange?: (capture: "screenshot" | "recording" | "none") => void;
  /** Called each time the form closes. */
  onClose?: () => void;
  /** Styling hooks: CSS custom properties such as `--earful-accent` go here. */
  style?: Record<string, string>;
  className?: string;
}

/**
 * The feedback tab and form, as a React component. Render it once, near the root of the layout.
 * In Next.js, put it in the root layout; it is a client component.
 */
export function Earful({
  endpoint,
  page,
  disableCapture,
  maxRecordingSeconds,
  modal,
  strings,
  categories,
  limits,
  requestInit,
  fetcher,
  challenge,
  onSent,
  onCaptureChange,
  onClose,
  style,
  className,
}: EarfulProps) {
  const ref = useRef<EarfulElement>(null);
  const onSentRef = useRef(onSent);
  onSentRef.current = onSent;
  const onCaptureRef = useRef(onCaptureChange);
  onCaptureRef.current = onCaptureChange;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Registered in an effect, so server rendering only ever emits the inert tag.
  useEffect(() => defineEarful(), []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.strings = { ...DEFAULT_STRINGS, ...strings };
    el.categories = categories ?? DEFAULT_CATEGORIES;
    el.limits = { ...DEFAULT_LIMITS, ...limits };
    el.requestInit = requestInit ?? {};
  }, [strings, categories, limits, requestInit]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.fetcher = fetcher ?? ((...args) => globalThis.fetch(...args));
  }, [fetcher]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.challenge = challenge ?? null;
  }, [challenge]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const listener = (event: Event) => onSentRef.current?.((event as CustomEvent<{ id: string | null }>).detail.id);
    el.addEventListener(SENT_EVENT, listener);
    return () => el.removeEventListener(SENT_EVENT, listener);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const listener = (event: Event) =>
      onCaptureRef.current?.((event as CustomEvent<{ capture: "screenshot" | "recording" | "none" }>).detail.capture);
    el.addEventListener(CAPTURE_EVENT, listener);
    return () => el.removeEventListener(CAPTURE_EVENT, listener);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const listener = () => onCloseRef.current?.();
    el.addEventListener(CLOSE_EVENT, listener);
    return () => el.removeEventListener(CLOSE_EVENT, listener);
  }, []);

  return createElement("earful-feedback", {
    ref,
    endpoint,
    page,
    capture: disableCapture ? "off" : undefined,
    "max-recording-seconds": maxRecordingSeconds,
    modal: modal ? "" : undefined,
    style,
    className,
  });
}

/** Opens the widget from any component: `const open = useOpenFeedback(); <button onClick={open}>`. */
export function useOpenFeedback(): () => void {
  return openFeedback;
}

export { CAPTURE_EVENT, CLOSE_EVENT, openFeedback };
