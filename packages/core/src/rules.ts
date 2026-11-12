/**
 * The rules of contract v1 that both sides need: limits, categories and the default messages.
 * Nothing here touches Node or the DOM, so the widget imports it too and tells visitors the same
 * thing before sending that the server would answer.
 */

/** Limits a server enforces. Every field has a contract default (see DEFAULT_LIMITS). */
export interface Limits {
  /** Characters (UTF-16 code units) in the trimmed message. */
  maxMessageLength: number;
  maxEmailLength: number;
  /** Longer page paths are cut, not refused. */
  maxPageLength: number;
  maxFiles: number;
  maxImageBytes: number;
  maxVideoBytes: number;
  maxTotalFileBytes: number;
  /** The whole request body, files and framing included. Over it: 413. */
  maxRequestBytes: number;
  /** Widest or tallest picture or video frame, in pixels, read from the file's headers. */
  maxDimension: number;
  /** Most pixels in one picture or video frame (width x height), read from the headers. */
  maxPixels: number;
  /** Most frames in an animated picture (GIF, APNG, animated WebP). */
  maxFrames: number;
  /** Most pixels an animation decodes in all: frames x canvas width x canvas height. */
  maxAnimationPixels: number;
  /** Most samples, and most chunks, an MP4's sample tables may declare, all tracks together. */
  maxVideoSamples: number;
  /** Allowed categories. Anything else becomes the last one. */
  categories: readonly string[];
}

const MiB = 1024 * 1024;

/** Contract v1 defaults. Kept equal to contract/limits.json by a test. */
export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxMessageLength: 2000,
  maxEmailLength: 320,
  maxPageLength: 200,
  maxFiles: 3,
  maxImageBytes: 3 * MiB,
  maxVideoBytes: 8 * MiB,
  maxTotalFileBytes: 9.5 * MiB,
  maxRequestBytes: 10 * MiB,
  maxDimension: 10_000,
  maxPixels: 40_000_000,
  maxFrames: 1000,
  maxAnimationPixels: 200_000_000,
  maxVideoSamples: 1_000_000,
  categories: Object.freeze(["bug", "idea", "other"]),
});

/** The keys of the default messages. */
export type MessageKey =
  | "message.required"
  | "message.tooLong"
  | "contactEmail.invalid"
  | "files.tooMany"
  | "files.totalTooLarge"
  | "file.empty"
  | "file.unsupported"
  | "file.imageTooLarge"
  | "file.videoTooLarge"
  | "file.tooManyVideos"
  | "file.videoNotAllowed"
  | "file.malformed"
  | "file.noVideo"
  | "file.metadataTrack"
  | "file.dimensionsTooLarge"
  | "file.tooManyFrames"
  | "file.animationTooLarge"
  | "request.tooLarge"
  | "request.unsupportedMediaType"
  | "request.malformed"
  | "request.rateLimited"
  | "challenge.failed";

export type Messages = Record<MessageKey, string>;

/** Contract v1 default messages. Kept equal to contract/messages.json by a test. */
export const DEFAULT_MESSAGES: Readonly<Messages> = Object.freeze({
  "message.required": "Please tell us what happened.",
  "message.tooLong": "Please keep it under {maxMessageLength} characters.",
  "contactEmail.invalid": "That doesn't look like an email address.",
  "files.tooMany": "Please attach at most {maxFiles} files.",
  "files.totalTooLarge": "Attachments can be up to {maxTotalFileMB} MB in total.",
  "file.empty": "That file is empty.",
  "file.unsupported": "Only pictures (PNG, JPEG, WebP, GIF) and videos (WebM, MP4) can be attached.",
  "file.imageTooLarge": "Pictures can be up to {maxImageMB} MB.",
  "file.videoTooLarge": "Videos can be up to {maxVideoMB} MB.",
  "file.tooManyVideos": "Only one video per report.",
  "file.videoNotAllowed": "Only pictures (PNG, JPEG, WebP, GIF) can be attached.",
  "file.malformed": "That file is damaged or incomplete.",
  "file.noVideo": "Only pictures and videos can be attached; this file has no video.",
  "file.metadataTrack": "This video has a location or sensor track that can't be removed. Please send a screen recording instead.",
  "file.dimensionsTooLarge": "Pictures and videos can be up to {maxDimension} pixels on a side and {maxMegapixels} megapixels.",
  "file.tooManyFrames": "Animations can have up to {maxFrames} frames.",
  "file.animationTooLarge": "Animations can be up to {maxAnimationMegapixels} megapixels across all their frames.",
  "request.tooLarge": "That report is too large to send.",
  "request.unsupportedMediaType": "Send the report as multipart/form-data or application/json.",
  "request.malformed": "The report could not be read.",
  "request.rateLimited": "That's a lot of feedback in a short time. Please try again in a minute.",
  "challenge.failed": "Please confirm you're a person and try again.",
});

/** Bytes as megabytes for people: one decimal, a trailing ".0" dropped (3, 9.5). */
export function formatMB(bytes: number): string {
  const rounded = Math.round((bytes / MiB) * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** Pixels as megapixels for people: one decimal, a trailing ".0" dropped (40, 12.5). */
export function formatMegapixels(pixels: number): string {
  const rounded = Math.round((pixels / 1_000_000) * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** A message with its {placeholders} filled from the limits in force. */
export function formatMessage(template: string, limits: Limits): string {
  const values: Record<string, string> = {
    maxMessageLength: String(limits.maxMessageLength),
    maxEmailLength: String(limits.maxEmailLength),
    maxFiles: String(limits.maxFiles),
    maxImageMB: formatMB(limits.maxImageBytes),
    maxVideoMB: formatMB(limits.maxVideoBytes),
    maxTotalFileMB: formatMB(limits.maxTotalFileBytes),
    maxRequestMB: formatMB(limits.maxRequestBytes),
    maxDimension: String(limits.maxDimension),
    maxMegapixels: formatMegapixels(limits.maxPixels),
    maxFrames: String(limits.maxFrames),
    maxAnimationMegapixels: formatMegapixels(limits.maxAnimationPixels),
  };
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

/**
 * The reply-address rule from the contract. A regular expression rather than a full RFC 5322
 * parser, so every implementation accepts exactly the same addresses (docs/contract.md, character for character).
 */
export const EMAIL_PATTERN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what the rule excludes
  // biome-ignore lint/complexity/noUselessEscapeInRegex: kept identical to the contract's text
  /^[^\u0000-\u0020\u007F-\u00A0\u1680\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\uFEFF@<>(),;:"\[\]\\]+@[^\u0000-\u0020\u007F-\u00A0\u1680\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\uFEFF@<>(),;:"\[\]\\]+\.[^\u0000-\u0020\u007F-\u00A0\u1680\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\uFEFF@<>(),;:"\[\]\\]+$/;

/** MIME types a browser reports for files the server will accept (a hint only; bytes decide). */
export const IMAGE_MIME_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/webp", "image/gif"];
/** QuickTime is what iPhones call their screen recordings; the bytes are ISO MP4. */
export const VIDEO_MIME_TYPES: readonly string[] = ["video/webm", "video/mp4", "video/quicktime"];
