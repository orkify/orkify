import { describe, expect, it } from 'vitest';
import {
  mapStrings,
  printable,
  printableLog,
  printableMessage,
  stripControls,
} from '../src/sanitize.js';

describe('stripControls', () => {
  it.each([
    ['colors', '\x1b[31mred\x1b[0m', 'red'],
    ['cursor movement and clearing', 'a\x1b[2J\x1b[1;1Hb', 'ab'],
    ['window title', 'a\x1b]0;title\x07b', 'ab'],
    ['clipboard access ended by ST', 'a\x1b]52;c;ZGF0YQ==\x1b\\b', 'ab'],
    ['device control strings', 'a\x1bPq payload\x1b\\b', 'ab'],
    ['terminal reset', 'a\x1bcb', 'ab'],
    ['charset selection', 'a\x1b(0b', 'ab'],
    ['8-bit CSI', 'a\x9b2Jb', 'ab'],
    ['8-bit OSC', 'a\x9d0;title\x9cb', 'ab'],
    ['backspace, bell, NUL and DEL', 'a\b\x07\0\x7fb', 'ab'],
    ['bidirectional overrides', 'a\u202e\u2066b', 'ab'],
    ['zero-width and tag characters', 'a\u200b\ufeff\u{e0041}\u{e007f}b', 'ab'],
  ])('removes %s', (_name, input, expected) => {
    expect(stripControls(input)).toBe(expected);
  });

  it('keeps tabs, newlines and other scripts', () => {
    const text = 'a\tb\nc \u4e16\u754c \u00fc \u{1f600}';
    expect(stripControls(text)).toBe(text);
  });

  it('turns carriage returns into newlines, so nothing is overwritten', () => {
    expect(stripControls('failed\rok\r\nend')).toBe('failed\nok\nend');
  });

  it('does not let an unterminated sequence hide the text after it', () => {
    expect(stripControls('a\x1b]0;b\nc\nd\x07')).toBe('a]0;b\nc\nd');
  });

  it('leaves no sequence behind when removing one joins two halves', () => {
    expect(stripControls('\x1b\x1b[31m[2J')).toBe('[2J');
  });

  it('handles long hostile input quickly', () => {
    const start = performance.now();
    stripControls('\x1b]'.repeat(200_000));
    stripControls(`\x1b[${'0'.repeat(400_000)}`);
    printableLog('\x1b[0;'.repeat(100_000));
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

/** The former implementation: right, but slow for long input. */
/* eslint-disable no-control-regex */
function referenceStripControls(text: string): string {
  return text
    .replace(
      /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]+[0-~]|\x1b[0-OQ-WYZ\\`-~]/g,
      ''
    )
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}
/* eslint-enable no-control-regex */

describe('long input', () => {
  const MB = 1024 * 1024;

  /** Time for `input` in relation to harmless text of the same length, so the machine does not matter. */
  function slowdown(fn: (text: string) => string, input: string): number {
    const time = (text: string) => {
      const start = performance.now();
      fn(text);
      return performance.now() - start;
    };
    const harmless = 'one line of text\n\x1b[31m'.repeat(input.length / 22);
    time(harmless); // warm up
    return time(input) / Math.max(time(harmless), 1);
  }

  it.each(['\x90', '\x98', '\x9d', '\x9e', '\x9f', '\x1b]', '\x1bP', '\x9b', '\x1b[', '\x1b '])(
    'takes time in proportion to its length for %j',
    { timeout: 600_000 },
    (chars) => {
      // 64 KB show the problem already, 1 MB would run for many minutes
      const small = chars.repeat((64 * 1024) / chars.length);
      expect(slowdown(stripControls, small)).toBeLessThan(200);
      expect(slowdown(stripControls, chars.repeat(MB / chars.length))).toBeLessThan(200);
    }
  );

  it(
    'printableLog takes time in proportion to the number of line breaks',
    { timeout: 60_000 },
    () => {
      const lines = (count: number) => `\x1b[31m${'\n'.repeat(count)}x`;
      expect(slowdown(printableLog, lines(64 * 1024))).toBeLessThan(200);
      expect(slowdown(printableLog, lines(MB))).toBeLessThan(200);
      expect(printableLog('\x1b[31ma\n\nb\n\n')).toBe('\x1b[31ma\n\nb\x1b[0m\n\n');
    }
  );

  it('gives the same result as the former expression', () => {
    const parts = ['\x1b', '\x07', '\x9c', '\x90', '\x9d', '\x9b', '\r', '\n', ']', 'P', '[', '\\'];
    parts.push('0', ';', 'm', ' ', '(', 'a', '\x1b]', '\x1b\\', '\x1b[31m');
    let seed = 1;
    for (let i = 0; i < 20_000; i++) {
      let text = '';
      for (let n = 0; n < 14; n++) {
        seed = (seed * 48271) % 2147483647;
        text += parts[seed % parts.length];
      }
      expect(stripControls(text)).toBe(referenceStripControls(text));
    }
  });
});

describe('printable', () => {
  it('shows control characters instead of sending them', () => {
    expect(printable('web\x1b[2J\r\n\x9b\u202e')).toBe('web\\x1b[2J\\x0d\\x0a\\x9b\\u{202e}');
  });

  it('leaves normal values unchanged', () => {
    expect(printable('my-app_1.2 \u00fc')).toBe('my-app_1.2 \u00fc');
    expect(printable(3)).toBe('3');
  });

  it('printableMessage keeps line breaks', () => {
    expect(printableMessage('one\ntwo\x1b[2J')).toBe('one\ntwo\\x1b[2J');
  });
});

describe('printableLog', () => {
  it('keeps colors and resets them before the line break', () => {
    expect(printableLog('\x1b[31mred\n')).toBe('\x1b[31mred\x1b[0m\n');
  });

  it('removes every other sequence', () => {
    expect(printableLog('\x1b[32mok\x1b[2J\x1b]0;t\x07!')).toBe('\x1b[32mok!\x1b[0m');
    expect(printableLog('a\x1b[1Ab')).toBe('ab');
  });
});

describe('mapStrings', () => {
  it('changes strings and keys at any depth and copies the rest', () => {
    const input = { a: 'x', list: [{ b: 'y', n: 1, flag: true, none: null }] };
    expect(mapStrings(input, (s) => s.toUpperCase())).toEqual({
      A: 'X',
      LIST: [{ B: 'Y', N: 1, FLAG: true, NONE: null }],
    });
    expect(input.a).toBe('x');
  });
});
