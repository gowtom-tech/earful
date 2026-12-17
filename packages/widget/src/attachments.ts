/**
 * Screenshots and short screen recordings in the browser. The limits and messages come from the
 * contract rules, so the visitor hears before sending what the server would answer; the server
 * still decides, from each file's bytes.
 */
import {
  DEFAULT_LIMITS,
  DEFAULT_MESSAGES,
  formatMessage,
  IMAGE_MIME_TYPES,
  type Limits,
  type MessageKey,
  type Messages,
  VIDEO_MIME_TYPES,
} from "@earful-dev/core/rules";

/** What the file input offers. */
export const ACCEPT = [...IMAGE_MIME_TYPES, ...VIDEO_MIME_TYPES].join(",");

export type AttachmentKind = "image" | "video";

/** A hint from the browser's type; the server decides from the bytes. */
export function kindOf(file: Blob): AttachmentKind | null {
  const type = (file.type.split(";")[0] ?? "").trim().toLowerCase();
  if (IMAGE_MIME_TYPES.includes(type)) return "image";
  if (VIDEO_MIME_TYPES.includes(type)) return "video";
  return null;
}

/** The first problem with this set of files, in the server's words, or null when it can be sent. */
export function attachmentProblem(
  files: readonly Blob[],
  limits: Limits = DEFAULT_LIMITS,
  messages: Messages = DEFAULT_MESSAGES,
): string | null {
  const say = (key: MessageKey) => formatMessage(messages[key], limits);
  if (files.length > limits.maxFiles) return say("files.tooMany");
  let videos = 0;
  let total = 0;
  for (const file of files) {
    if (file.size === 0) return say("file.empty");
    const kind = kindOf(file);
    if (!kind) return say("file.unsupported");
    if (kind === "image" && file.size > limits.maxImageBytes) return say("file.imageTooLarge");
    if (kind === "video") {
      if (file.size > limits.maxVideoBytes) return say("file.videoTooLarge");
      videos += 1;
      if (videos > 1) return say("file.tooManyVideos");
    }
    total += file.size;
  }
  return total > limits.maxTotalFileBytes ? say("files.totalTooLarge") : null;
}

type DisplayMedia = Pick<MediaDevices, "getDisplayMedia">;

/**
 * Whether this browser can capture its screen (desktop Chrome, Edge, Firefox, Safari). Phones have
 * no getDisplayMedia; there, visitors attach the phone's own screenshot or recording.
 */
export function canCaptureScreen(media: Partial<DisplayMedia> | undefined = globalThis.navigator?.mediaDevices): boolean {
  return typeof media?.getDisplayMedia === "function" && typeof globalThis.MediaRecorder === "function";
}

/** A refused share prompt is the visitor changing their mind, not an error to show. */
export const isCancel = (error: unknown) =>
  typeof DOMException !== "undefined" && error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError");

/**
 * Asks the browser to share a tab or window; the visitor chooses in its own prompt. The whole
 * screen is not offered where the browser can leave it out: a 30-second recording of it would carry
 * other apps and notifications (codes, chats) the visitor never meant to send.
 */
function shareScreen(media: DisplayMedia): Promise<MediaStream> {
  return media.getDisplayMedia({
    video: { frameRate: 15, displaySurface: "browser" },
    audio: false,
    // Chrome: offer "this tab" first, which is what a bug report on a website usually needs.
    preferCurrentTab: true,
    selfBrowserSurface: "include",
    // Chrome: no "share this tab instead" button that would move the capture mid-recording.
    surfaceSwitching: "exclude",
    monitorTypeSurfaces: "exclude",
  } as DisplayMediaStreamOptions);
}

const stopAll = (stream: MediaStream) => {
  for (const track of stream.getTracks()) track.stop();
};

/** One still frame of what the visitor shares, as PNG, at most 1920 px wide. Sharing stops at once. */
export async function captureScreenshot(media: DisplayMedia = navigator.mediaDevices): Promise<File> {
  const stream = await shareScreen(media);
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.srcObject = stream;
    await video.play();
    // The first frames after sharing starts can be blank while the capture warms up.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const scale = Math.min(1, 1920 / (video.videoWidth || 1920));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round((video.videoWidth || 1280) * scale);
    canvas.height = Math.round((video.videoHeight || 720) * scale);
    canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("The screenshot could not be made.");
    return new File([blob], "screenshot.png", { type: "image/png" });
  } finally {
    stopAll(stream);
  }
}

export interface Recording {
  /** Stops now (it also stops by itself at the time limit, near the size limit, or when sharing ends). */
  stop(): void;
  /** The finished WebM video. */
  result: Promise<File>;
}

/** The best WebM this browser can write: VP9, then VP8, then whatever it calls WebM. */
export function recordingMimeType(isSupported: (type: string) => boolean = (t) => MediaRecorder.isTypeSupported(t)): string {
  for (const type of ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]) {
    if (isSupported(type)) return type;
  }
  return "";
}

/**
 * Records what the visitor shares, for up to `maxSeconds`, at a bitrate that keeps 30 s well under
 * the 8 MB video limit (1.2 Mbit/s is about 4.5 MB). `onTick` gets the elapsed whole seconds.
 */
export async function startScreenRecording(
  onTick: (seconds: number) => void,
  { maxSeconds = 30, maxBytes = DEFAULT_LIMITS.maxVideoBytes, media = navigator.mediaDevices as DisplayMedia } = {},
): Promise<Recording> {
  const stream = await shareScreen(media);
  let recorder: MediaRecorder;
  try {
    const mimeType = recordingMimeType();
    recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 1_200_000 });
  } catch (error) {
    // Never leave the screen shared (and the browser's sharing indicator on) after a failure.
    stopAll(stream);
    throw error;
  }

  const chunks: Blob[] = [];
  let bytes = 0;
  let seconds = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const result = new Promise<File>((resolve, reject) => {
    recorder.ondataavailable = (event) => {
      if (event.data.size === 0) return;
      chunks.push(event.data);
      bytes += event.data.size;
      // Leave room for the last chunk: stop a little before the limit.
      if (bytes > maxBytes - 512 * 1024 && recorder.state === "recording") recorder.stop();
    };
    recorder.onstop = () => {
      clearInterval(timer);
      stopAll(stream);
      const blob = new Blob(chunks, { type: "video/webm" });
      if (blob.size === 0) reject(new Error("Nothing was recorded."));
      else resolve(new File([blob], "recording.webm", { type: "video/webm" }));
    };
  });

  const stop = () => {
    if (recorder.state === "recording") recorder.stop();
  };
  // The browser's own "Stop sharing" button ends the track; treat it as Stop.
  for (const track of stream.getVideoTracks()) track.addEventListener("ended", stop);

  timer = setInterval(() => {
    seconds += 1;
    onTick(seconds);
    if (seconds >= maxSeconds) stop();
  }, 1000);

  try {
    recorder.start(1000);
  } catch (error) {
    clearInterval(timer);
    stopAll(stream);
    throw error;
  }
  return { stop, result };
}
