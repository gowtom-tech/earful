import { DEFAULT_LIMITS, DEFAULT_MESSAGES, EMAIL_PATTERN, formatMessage, type Limits, type MessageKey, type Messages } from "./rules.js";
import { sanitizeStructure } from "./sanitize.js";
import { contentTypeOf, extensionOf, isVideo, sniffFile } from "./sniff.js";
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

const text = (value: unknown): string | null => (typeof value === "string" ? value.trim() : null);

/** The files that may be kept (none when anything was refused), and why the others were not. */
export function validateFiles(
  files: readonly Uint8Array[],
  limits: Limits = DEFAULT_LIMITS,
  say: (key: MessageKey) => string = (key) => formatMessage(DEFAULT_MESSAGES[key], limits),
  policy: FilePolicy = {},
): { accepted: AcceptedFile[]; errors: ValidationErrors } {
  const errors: ValidationErrors = {};
  if (files.length > limits.maxFiles) {
    errors.files = [say("files.tooMany")];
    return { accepted: [], errors };
  }

  const accepted: AcceptedFile[] = [];
  let videos = 0;
  let total = 0;
  files.forEach((bytes, index) => {
    const key = `files[${index}]`;
    if (bytes.length === 0) {
      errors[key] = [say("file.empty")];
      return;
    }
    const kind = sniffFile(bytes);
    if (!kind) {
      errors[key] = [say("file.unsupported")];
      return;
    }
    if (isVideo(kind)) {
      if (policy.allowVideo === false) {
        errors[key] = [say("file.videoNotAllowed")];
        return;
      }
      if (bytes.length > limits.maxVideoBytes) {
        errors[key] = [say("file.videoTooLarge")];
        return;
      }
      videos += 1;
      if (videos > 1) {
        errors[key] = [say("file.tooManyVideos")];
        return;
      }
    } else if (bytes.length > limits.maxImageBytes) {
      errors[key] = [say("file.imageTooLarge")];
      return;
    }
    // Cut what follows the file's end, strip metadata, check the declared size: before anything decodes it.
    const structure = sanitizeStructure(kind, bytes, limits, {
      skipDimensionLimits: policy.dangerouslySkipDimensionLimits,
      allowMetadataTracks: policy.dangerouslyAllowMetadataTracks,
    });
    if (!structure.ok) {
      errors[key] = [say(structure.error)];
      return;
    }
    total += bytes.length;
    const kept = policy.dangerouslyKeepOriginalFiles ? bytes : structure.bytes;
    accepted.push({ index, kind, contentType: contentTypeOf(kind), extension: extensionOf(kind), bytes: kept });
  });

  if (Object.keys(errors).length === 0 && total > limits.maxTotalFileBytes) {
    errors.files = [say("files.totalTooLarge")];
  }
  return Object.keys(errors).length === 0 ? { accepted, errors } : { accepted: [], errors };
}

/** A same-site path without query or fragment, cut to the limit, or null. */
export function normalisePage(value: unknown, maxLength: number = DEFAULT_LIMITS.maxPageLength): string | null {
  const raw = text(value);
  if (!raw) return null;
  const cut = raw.search(/[?#]/);
  const path = cut >= 0 ? raw.slice(0, cut) : raw;
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  return path.length > maxLength ? path.slice(0, maxLength) : path;
}

/** The category if allowed, else the last allowed one. */
export function normaliseCategory(value: unknown, categories: readonly string[] = DEFAULT_LIMITS.categories): string {
  const raw = text(value)?.toLowerCase();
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

  const message = text(raw.message);
  if (!message) errors.message = [say("message.required")];
  else if (message.length > limits.maxMessageLength) errors.message = [say("message.tooLong")];

  const email = text(raw.contactEmail) || null;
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
