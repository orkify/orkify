import { execFile, spawn } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  forgetProcessStats,
  getProcessStats,
  parseDuration,
} from '../../src/daemon/process-stats.js';

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, execFile: vi.fn(original.execFile) };
});

/** Answer of `ps` for the next call. */
function psPrints(stdout: string): void {
  vi.mocked(execFile).mockImplementationOnce(((...args: unknown[]) => {
    (args.at(-1) as (err: null, out: string, stderr: string) => void)(null, stdout, '');
  }) as never);
}

beforeEach(() => forgetProcessStats());

describe('parseDuration', () => {
  it.each([
    ['0:00.02', 20],
    ['14:27.26', 867_260],
    ['00:20', 20_000],
    ['01:50:50', 6_650_000],
    ['2-40:50:53', 319_853_000],
    ['1-02:03:04.07', 93_784_070],
  ])('%s', (text, expected) => {
    expect(parseDuration(text)).toBe(expected);
  });
});

describe.skipIf(process.platform !== 'darwin')('with ps', () => {
  it('reports memory in bytes and CPU use since the last call', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      psPrints('  1000   01:40   0:10.00\n');
      expect(await getProcessStats(7)).toEqual({ memory: 1_024_000, cpu: 10 });
      vi.advanceTimersByTime(2000);
      psPrints('  2000   01:42   0:11.00\n');
      expect(await getProcessStats(7)).toEqual({ memory: 2_048_000, cpu: 50 });
      // Another process with the same number
      vi.advanceTimersByTime(1000);
      psPrints('  500   00:02   0:01.00\n');
      expect(await getProcessStats(7)).toEqual({ memory: 512_000, cpu: 50 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(process.platform === 'win32')('a real process', () => {
  it('has plausible values', async () => {
    const busy = spawn(process.execPath, ['-e', 'for (;;);'], { stdio: 'ignore' });
    try {
      await getProcessStats(busy.pid as number);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const { cpu, memory } = await getProcessStats(busy.pid as number);
      expect(cpu).toBeGreaterThan(20);
      expect(cpu).toBeLessThan(200);
      expect(memory).toBeGreaterThan(10 * 1024 * 1024);
    } finally {
      busy.kill('SIGKILL');
    }
  });

  it('that does not exist is an error', async () => {
    await expect(getProcessStats(2 ** 22 + 12_345)).rejects.toThrow();
  });
});
