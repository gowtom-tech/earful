// Visitor text by the contract's own rules (docs/contract.md), never by a language's idea of
// whitespace or control characters: JavaScript, .NET and Java disagree on several. Internal: not
// part of the package's API.

/**
 * Characters considered whitespace for trimming visitor text: U+0009–U+000D, U+0020, U+0085,
 * U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF.
 */
const TRIM_CHARS =
  "\u0009\u000a\u000b\u000c\u000d\u0020\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/** Removes the contract's whitespace (TRIM_CHARS) from both ends: JavaScript's trim() has a different set. */
export function trimSpace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && TRIM_CHARS.includes(value.charAt(start))) start++;
  while (end > start && TRIM_CHARS.includes(value.charAt(end - 1))) end--;
  return value.slice(start, end);
}

/**
 * Removes control characters anywhere in the string: U+0000–U+0008, U+000B, U+000C,
 * U+000E–U+001F, U+007F–U+009F. Tab (U+0009), LF (U+000A) and CR (U+000D) stay.
 */
export function stripControls(value: string): string {
  return value.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control chars must be stripped per contract
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g,
    "",
  );
}
