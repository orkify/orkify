import { describe, expect, it } from 'vitest';
import { isCrash } from '../../src/daemon/worker-exit.js';

describe('isCrash', () => {
  it.each([
    ['clean exit', { code: 0, signal: null }, false],
    ['failure exit code', { code: 1, signal: null }, true],
    ['failure exit code while stopping', { code: 1, signal: null, expected: true }, true],
    ['Windows access violation', { code: 3221225477, signal: null }, true],
    ['out-of-memory kill', { code: null, signal: 'SIGKILL' }, true],
    ['segmentation fault', { code: null, signal: 'SIGSEGV' }, true],
    ['abort', { code: null, signal: 'SIGABRT' }, true],
    ['bus error', { code: null, signal: 'SIGBUS' }, true],
    ['kill timeout during a stop', { code: null, signal: 'SIGKILL', expected: true }, false],
    ['stop without a signal handler', { code: null, signal: 'SIGTERM', expected: true }, false],
    ['SIGTERM to the process group', { code: null, signal: 'SIGTERM' }, false],
    ['Ctrl-C in the terminal', { code: null, signal: 'SIGINT' }, false],
    ['closed terminal', { code: null, signal: 'SIGHUP' }, false],
    ['neither code nor signal', { code: null, signal: null }, false],
  ])('%s', (_name, exit, expected) => {
    expect(isCrash(exit)).toBe(expected);
  });
});
