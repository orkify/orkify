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
