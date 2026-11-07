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
  type Category,
  DEFAULT_CATEGORIES,
  DEFAULT_STRINGS,
  defineFeedbackRelay,
  FeedbackRelayElement,
  OPEN_EVENT,
  SENT_EVENT,
  type WidgetStrings,
} from "./element.js";
export { type Report, type SendResult, sendReport } from "./send.js";

/** Opens the widget from anywhere: a menu item, an error page, a keyboard shortcut. */
export function openFeedback(): void {
  window.dispatchEvent(new Event("feedback-relay:open"));
}
