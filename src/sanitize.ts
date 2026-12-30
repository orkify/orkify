/**
 * Neutralize terminal escape sequences and other control characters in text that
 * orkify does not control: process names, paths, error messages, log lines.
 */

/* eslint-disable no-control-regex */

// Color and text style only (SGR). Cannot move the cursor or talk to the terminal.
const SGR = /\x1b\[[0-9;:]*m/;

const SEQUENCE = new RegExp(
  [
    // Group 1: start of OSC, DCS, SOS, PM, APC. `removeSequences` looks for the end.
    '(\\x1b[\\]PX^_]|[\\x90\\x98\\x9d-\\x9f])',
    // CSI
    '(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]',
    // Two-character and charset sequences. String introducers are left out: when
    // unterminated only their ESC is removed.
    '\\x1b[ -/]+[0-~]',
    '\\x1b[0-OQ-WYZ\\\\`-~]',
  ].join('|'),
  'g'
);

// Where the content of an OSC, DCS, ... stops: at a terminator, or at a line break,
// so an unterminated sequence cannot hide the text after it
const STRING_STOP = /[\x07\x1b\x9c\r\n]/g;

// C0 and C1 controls, except tab and newline
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// Bidirectional overrides, zero-width characters, line separators and Unicode tag
// characters: invisible, or able to display text differently from what it is
const INVISIBLE = /[\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

const UNPRINTABLE = new RegExp(`[\\x00-\\x1f\\x7f-\\x9f]|${INVISIBLE.source}`, 'gu');

/* eslint-enable no-control-regex */

/**
 * Reads the text once. A single regex would search for the end of a string sequence
 * again from every introducer, which takes minutes for a long line full of them.
 */
function removeSequences(text: string): string {
  let result = '';
  let kept = 0; // everything before is in `result`
  let stop = -1; // the first stop at or after the last introducer
  SEQUENCE.lastIndex = 0;
  for (let match = SEQUENCE.exec(text); match; match = SEQUENCE.exec(text)) {
    let end = SEQUENCE.lastIndex;
    if (match[1] !== undefined) {
      if (stop < end) {
        STRING_STOP.lastIndex = end;
        stop = STRING_STOP.exec(text)?.index ?? text.length;
      }
      if (text[stop] === '\x07' || text[stop] === '\x9c') end = stop + 1;
      else if (text.startsWith('\x1b\\', stop)) end = stop + 2;
      else continue; // unterminated
      SEQUENCE.lastIndex = end;
    }
    result += text.slice(kept, match.index);
    kept = end;
  }
  return result + text.slice(kept);
}

/** Remove escape sequences and control characters. Keeps tabs and newlines. */
export function stripControls(text: string): string {
  return removeSequences(text).replace(/\r\n?/g, '\n').replace(CONTROLS, '').replace(INVISIBLE, '');
}

/**
 * Make a value safe to print inside one line of terminal output. Control
 * characters are shown as escapes (`\x1b`) instead of removed, so two names that
 * differ only in them do not look the same.
 */
export function printable(value: unknown): string {
  return String(value).replace(UNPRINTABLE, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u{${code.toString(16)}}`;
  });
}

/** Like `printable`, for messages that may span several lines. */
export function printableMessage(value: unknown): string {
  return String(value).split('\n').map(printable).join('\n');
}

/** Make log output safe to print. Colors stay, everything else that controls the terminal goes. */
export function printableLog(text: string): string {
  const parts = text.split(new RegExp(`(${SGR.source})`));
  if (parts.length === 1) return stripControls(text);

  // Odd entries are the color sequences. Reset at the end so they cannot leak out.
  const safe = parts.map((part, i) => (i % 2 ? part : stripControls(part))).join('');
  let end = safe.length;
  while (safe[end - 1] === '\n') end--;
  return `${safe.slice(0, end)}\x1b[0m${safe.slice(end)}`;
}

/** Copy plain JSON-like data with `fn` applied to every string in it, keys included. */
export function mapStrings<T>(value: T, fn: (text: string) => string): T {
  const map = (v: unknown): unknown => {
    if (typeof v === 'string') return fn(v);
    if (Array.isArray(v)) return v.map(map);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, entry]) => [fn(k), map(entry)]));
    }
    return v;
  };
  return map(value) as T;
}
