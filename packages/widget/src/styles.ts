/**
 * Shadow-DOM styles. Everything a host may want to change is a custom property set on the element
 * (`earful-feedback { --earful-accent: #7c3aed }`), or reachable through `::part(tab)` and `::part(panel)`.
 */
export const STYLES = `
:host {
  --earful-accent: #059669;
  --earful-accent-hover: #047857;
  --earful-accent-soft: #ecfdf5;
  --earful-on-accent: #ffffff;
  --earful-bg: #ffffff;
  --earful-text: #18181b;
  --earful-muted: #52525b;
  --earful-border: #d4d4d8;
  --earful-danger: #dc2626;
  --earful-radius: 12px;
  --earful-font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --earful-z: 2147483000;
  font-family: var(--earful-font);
  color: var(--earful-text);
}
@media (prefers-color-scheme: dark) {
  :host {
    --earful-accent-soft: #022c22;
    --earful-bg: #18181b;
    --earful-text: #f4f4f5;
    --earful-muted: #a1a1aa;
    --earful-border: #3f3f46;
    --earful-danger: #f87171;
  }
}
@media print { :host { display: none; } }
[hidden] { display: none !important; }
* { box-sizing: border-box; }
.sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

/* A slim tab on the right edge, vertically centred: it never covers the bottom-right corner,
   where chat bubbles, video controls and cookie banners live. */
.tab {
  position: fixed; top: 50%; right: 0; z-index: var(--earful-z);
  transform: translateY(-50%) rotate(180deg); writing-mode: vertical-rl;
  padding: 12px 6px; border: 0; border-radius: 0 6px 6px 0;
  background: var(--earful-accent); color: var(--earful-on-accent);
  font: 500 12px/1 var(--earful-font); letter-spacing: 0.03em; cursor: pointer;
  box-shadow: 0 2px 8px rgb(0 0 0 / 0.2);
}
.tab:hover { background: var(--earful-accent-hover); }
.tab:focus-visible, button:focus-visible, .btn:focus-within, .chip:focus-within { outline: 2px solid var(--earful-accent); outline-offset: 2px; }

.panel {
  position: fixed; top: 50%; right: 8px; z-index: var(--earful-z);
  transform: translateY(-50%);
  width: min(22rem, calc(100vw - 1rem)); max-height: calc(100dvh - 1rem); overflow-y: auto;
  padding: 16px; border: 1px solid var(--earful-border); border-radius: var(--earful-radius);
  background: var(--earful-bg); box-shadow: 0 20px 40px rgb(0 0 0 / 0.2);
  font-size: 14px;
}
.panel.capturing, .backdrop.capturing { visibility: hidden; }
/* modal: the form in the middle of the screen, over a backdrop that closes it when clicked. */
.backdrop { position: fixed; inset: 0; z-index: var(--earful-z); background: rgb(0 0 0 / 0.6); }
:host([modal]) .panel { left: 50%; right: auto; transform: translate(-50%, -50%); }
.head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
h2 { margin: 0; font-size: 16px; font-weight: 600; }
form { display: grid; gap: 12px; }
fieldset { margin: 0; padding: 0; border: 0; display: flex; flex-wrap: wrap; gap: 8px; }
.chip {
  cursor: pointer; padding: 4px 12px; border: 1px solid var(--earful-border); border-radius: 999px;
  font-size: 12px; font-weight: 500; color: var(--earful-muted);
}
.chip:has(input:checked) { border-color: var(--earful-accent); background: var(--earful-accent-soft); color: var(--earful-text); }
.field { display: grid; gap: 4px; font-weight: 500; }
.field small { font-weight: 400; color: var(--earful-muted); }
textarea, input[type="email"] {
  width: 100%; padding: 8px 12px; border: 1px solid var(--earful-border); border-radius: 8px;
  background: var(--earful-bg); color: var(--earful-text); font: 14px/1.4 var(--earful-font);
}
textarea { resize: vertical; }
textarea:focus, input[type="email"]:focus { outline: none; border-color: var(--earful-accent); box-shadow: 0 0 0 1px var(--earful-accent); }
.attach { display: grid; gap: 8px; }
.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.btn {
  cursor: pointer; padding: 4px 10px; border: 1px solid var(--earful-border); border-radius: 6px;
  background: transparent; color: var(--earful-text); font: 500 12px/1.4 var(--earful-font);
}
.btn:hover { border-color: var(--earful-muted); }
.hint { margin: 0; font-size: 12px; color: var(--earful-muted); }
.previews { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; padding: 0; list-style: none; }
.previews li { position: relative; }
.previews img, .previews video { display: block; width: 56px; height: 56px; object-fit: cover; border-radius: 6px; background: #18181b; }
.previews video { width: 80px; }
.remove {
  position: absolute; top: -6px; right: -6px; width: 20px; height: 20px; padding: 0;
  border: 0; border-radius: 999px; background: #27272a; color: #fff; font-size: 12px; cursor: pointer;
}
.error { margin: 0; color: var(--earful-danger); }
.error.small { font-size: 12px; }
.primary {
  width: 100%; padding: 8px 12px; border: 0; border-radius: 8px; cursor: pointer;
  background: var(--earful-accent); color: var(--earful-on-accent); font: 500 14px/1.4 var(--earful-font);
}
.primary:hover { background: var(--earful-accent-hover); }
.primary:disabled { opacity: 0.5; cursor: not-allowed; }
.icon { padding: 2px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--earful-muted); font-size: 18px; cursor: pointer; }
.icon:hover { color: var(--earful-text); }
.sent { display: grid; gap: 12px; }
.sent p { margin: 0; color: var(--earful-muted); }
.pill {
  position: fixed; bottom: 16px; left: 50%; z-index: var(--earful-z); transform: translateX(-50%);
  display: flex; align-items: center; gap: 12px; padding: 8px 16px; border-radius: 999px;
  background: #18181b; color: #fff; font-size: 14px; box-shadow: 0 10px 30px rgb(0 0 0 / 0.3);
}
.pill-text { display: grid; gap: 2px; }
.pill-hint { font-size: 12px; color: #d4d4d8; max-width: 22rem; }
.dot { width: 10px; height: 10px; border-radius: 999px; background: #ef4444; animation: pulse 1s infinite alternate; }
@keyframes pulse { to { opacity: 0.3; } }
@media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
.pill button { padding: 2px 12px; border: 0; border-radius: 999px; background: #fff; color: #18181b; font-weight: 600; font-size: 12px; cursor: pointer; }
/* The honeypot (docs/spam.md): off-screen rather than display:none, which some bots skip. */
.trap { position: absolute; left: -10000px; top: auto; width: 1px; height: 1px; overflow: hidden; }
`;
