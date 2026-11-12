import { DEFAULT_LIMITS, DEFAULT_MESSAGES, EMAIL_PATTERN, formatMessage, type Limits, type MessageKey, type Messages } from "./rules.js";
import { sanitizeStructure } from "./sanitize.js";
import { contentTypeOf, extensionOf, isVideo, sniffFile } from "./sniff.js";
import { stripControls, trimSpace } from "./text.js";
import type { AcceptedFile } from "./types.js";

/** A report as it arrived, before any checks. Text fields may be anything the client sent. */
export interface RawSubmission {
  category?: unknown;
  message?: unknown;
  contactEmail?: unknown;
  page?: unknown;
  /** Honeypot field: when present and non-blank the submission is spam. */
  website?: unknown;
  /** Cloudflare Turnstile challenge token. */
  challengeToken?: unknown;
  /** The `files` parts, in order. */
  files?: readonly Uint8Array[];
}

/** A report that passed every check, normalised. */
export interface ValidSubmission {
  category: string;
  message: string;
  contactEmail: string | null;
  page: string | null;
  files: AcceptedFile[];
}

/** Field key → messages, as in the problem details body. */
export type ValidationErrors = Record<string, string[]>;

export type ValidationResult = { ok: true; value: ValidSubmission } | { ok: false; errors: ValidationErrors };

/** How files are checked; the parts of `AttachmentOptions` that validation needs. */
export interface FilePolicy {
  /** Accept one video per report. Default true. */
  allowVideo?: boolean;
  /** Keep the bytes exactly as uploaded instead of the structurally sanitized ones. Dangerous. */
  dangerouslyKeepOriginalFiles?: boolean;
  /** Do not enforce maxDimension, maxPixels and maxFrames. Dangerous. */
  dangerouslySkipDimensionLimits?: boolean;
  /** Keep the samples of MP4 timed-metadata tracks (GPS, sensors) instead of zeroing them. Dangerous. */
  dangerouslyAllowMetadataTracks?: boolean;
}

export interface ValidationOptions {
  limits?: Partial<Limits>;
  messages?: Partial<Messages>;
  /** @experimental */
  files?: FilePolicy;
}

/** A string trimmed by the contract's whitespace set, or null for anything else. */
const trimmed = (value: unknown): string | null => (typeof value === "string" ? trimSpace(value) : null);

/** The files that may be kept (none when anything was refused), and why the others were not. */
export function validateFiles(
  files: readonly Uint8Array[],
  limits: Limits = DEFAULT_LIMITS,
  say: (key: MessageKey) => string = (key) => formatMessage(DEFAULT_MESSAGES[key], limits),
  policy: FilePolicy = {},
): { accepted: AcceptedFile[]; errors: ValidationErrors } {
  if (files.length > limits.maxFiles) {
    return { accepted: [], errors: { files: [say("files.tooMany")] } };
  }

  const result = processFiles(files, limits, say, policy);
  if (Object.keys(result.errors).length === 0 && result.total > limits.maxTotalFileBytes) {
    result.errors.files = [say("files.totalTooLarge")];
  }
  return Object.keys(result.errors).length === 0
    ? { accepted: result.accepted, errors: result.errors }
    : { accepted: [], errors: result.errors };
}

interface FileProcessResult {
  accepted: AcceptedFile[];
  errors: ValidationErrors;
  total: number;
}

function processFiles(
  files: readonly Uint8Array[],
  limits: Limits,
  say: (key: MessageKey) => string,
  policy: FilePolicy,
): FileProcessResult {
  const errors: ValidationErrors = {};
  const accepted: AcceptedFile[] = [];
  let videos = 0;
  let total = 0;
  files.forEach((bytes, index) => {
    const key = `files[${index}]`;
    const fileResult = processSingleFile(bytes, key, index, videos, limits, say, policy);
    if (fileResult.added) {
      accepted.push(fileResult.added);
      if (fileResult.kindIsVideo) videos++;
      total += bytes.length;
    } else if (fileResult.newErrors) {
      Object.assign(errors, fileResult.newErrors);
    }
  });
  return { accepted, errors, total };
}

interface SingleFileResult {
  added?: AcceptedFile;
  newErrors?: ValidationErrors;
  kindIsVideo: boolean;
}

function processSingleFile(
  bytes: Uint8Array,
  key: string,
  index: number,
  videos: number,
  limits: Limits,
  say: (key: MessageKey) => string,
  policy: FilePolicy,
): SingleFileResult {
  if (bytes.length === 0) return { newErrors: { [key]: [say("file.empty")] }, kindIsVideo: false };

  const kind = sniffFile(bytes);
  if (!kind) return { newErrors: { [key]: [say("file.unsupported")] }, kindIsVideo: false };

  if (isVideo(kind)) {
    if (policy.allowVideo === false) return { newErrors: { [key]: [say("file.videoNotAllowed")] }, kindIsVideo: true };
    if (bytes.length > limits.maxVideoBytes) return { newErrors: { [key]: [say("file.videoTooLarge")] }, kindIsVideo: true };
    if (videos + 1 > 1) return { newErrors: { [key]: [say("file.tooManyVideos")] }, kindIsVideo: true };
  } else if (bytes.length > limits.maxImageBytes) {
    return { newErrors: { [key]: [say("file.imageTooLarge")] }, kindIsVideo: false };
  }

  const structure = sanitizeStructure(kind, bytes, limits, {
    skipDimensionLimits: policy.dangerouslySkipDimensionLimits,
    allowMetadataTracks: policy.dangerouslyAllowMetadataTracks,
  });
  if (!structure.ok) return { newErrors: { [key]: [say(structure.error)] }, kindIsVideo: isVideo(kind) };

  const kept = policy.dangerouslyKeepOriginalFiles ? bytes : structure.bytes;
  return {
    added: { index, kind, contentType: contentTypeOf(kind), extension: extensionOf(kind), bytes: kept },
    kindIsVideo: isVideo(kind),
  };
}

/** Characters a browser's path never holds (docs/contract.md): a page with one is stored as null. */
const PAGE_REFUSED =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the contract requires these ranges to be checked
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/;

/** A same-site path without query or fragment, cut to the limit, or null. */
export function normalisePage(value: unknown, maxLength: number = DEFAULT_LIMITS.maxPageLength): string | null {
  const raw = trimmed(value);
  if (!raw) return null;
  const cut = raw.search(/[?#]/);
  const path = cut >= 0 ? raw.slice(0, cut) : raw;
  if (PAGE_REFUSED.test(path)) return null;
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  if (path.length > maxLength) {
    const trimmedPath = path.slice(0, maxLength);
    const last = trimmedPath.charCodeAt(trimmedPath.length - 1);
    // Never between the two halves of a surrogate pair.
    if (last >= 0xd800 && last <= 0xdbff) return trimmedPath.slice(0, maxLength - 1);
    return trimmedPath;
  }
  return path;
}

/** The category if allowed, else the last allowed one. */
export function normaliseCategory(value: unknown, categories: readonly string[] = DEFAULT_LIMITS.categories): string {
  const raw = trimmed(value)?.toLowerCase();
  const fallback = categories[categories.length - 1] ?? "other";
  return raw && categories.includes(raw) ? raw : fallback;
}

/** Checks text and files together; nothing is accepted unless all of it is valid. */
export function validateSubmission(raw: RawSubmission, options: ValidationOptions = {}): ValidationResult {
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const messages: Messages = { ...DEFAULT_MESSAGES, ...options.messages };
  const say = (key: MessageKey) => formatMessage(messages[key], limits);

  const files = validateFiles(raw.files ?? [], limits, say, options.files);
  const errors: ValidationErrors = { ...files.errors };

  const rawMessage = typeof raw.message === "string" ? raw.message : null;
  const message = rawMessage !== null ? trimSpace(stripControls(rawMessage)) : null;
  if (!message) errors.message = [say("message.required")];
  else if (message.length > limits.maxMessageLength) errors.message = [say("message.tooLong")];

  const email = trimmed(raw.contactEmail) || null;
  if (email !== null && (email.length > limits.maxEmailLength || !EMAIL_PATTERN.test(email))) {
    errors.contactEmail = [say("contactEmail.invalid")];
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      category: normaliseCategory(raw.category, limits.categories),
      message: message as string,
      contactEmail: email,
      page: normalisePage(raw.page, limits.maxPageLength),
      files: files.accepted,
    },
  };
}
