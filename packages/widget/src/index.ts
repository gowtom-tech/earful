/** The upload and text limits the widget checks before sending; set `limits` to match the server's. */
export { DEFAULT_LIMITS, type Limits } from "@earful-dev/core/rules";
export {
  ACCEPT,
  type AttachmentKind,
  attachmentProblem,
  canCaptureScreen,
  captureScreenshot,
  kindOf,
  type Recording,
  recordingMimeType,
  startScreenRecording,
} from "./attachments.js";
export {
  CAPTURE_EVENT,
  type Category,
  CLOSE_EVENT,
  DEFAULT_CATEGORIES,
  DEFAULT_STRINGS,
  defineEarful,
  EarfulElement,
  OPEN_EVENT,
  SENT_EVENT,
  type WidgetStrings,
} from "./element.js";
export { type Report, type SendResult, sendReport } from "./send.js";

/** Opens the widget from anywhere: a menu item, an error page, a keyboard shortcut. */
export function openFeedback(): void {
  window.dispatchEvent(new Event("earful:open"));
}
