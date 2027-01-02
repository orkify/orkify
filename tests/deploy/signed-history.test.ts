import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordDeploy, refuseOldArtifact, touchHistory } from '../../src/deploy/signed-history.js';

const HOUR = 60 * 60_000;
const NOW = Date.UTC(2027, 0, 15);
const artifact = (id: number, signedAt: number) => ({
  sha256: id.toString(16).padStart(64, '0'),
  sizeBytes: 1,
  signedAt,
});

describe('old signed artifacts', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'orkify-history-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const check = (id: number, signedAt: number) => () =>
    refuseOldArtifact(dir, artifact(id, signedAt), 0, NOW);
  const deployed = (id: number, signedAt: number) => recordDeploy(dir, artifact(id, signedAt));

  it('any is accepted on a server that ran none yet', () => {
    expect(check(1, 1)).not.toThrow();
  });

  it('a newer one is accepted, an older or equally old one is not', () => {
    deployed(1, NOW - HOUR);
    expect(check(2, NOW - HOUR + 1)).not.toThrow();
    expect(check(2, NOW - HOUR)).toThrow('Upload it again');
    expect(check(2, NOW - 2 * HOUR)).toThrow('Upload it again');
  });

  it('one that ran here can come back, and does not open the way for others', () => {
    deployed(1, NOW - 3 * HOUR);
    deployed(3, NOW - HOUR);
    expect(check(1, NOW - 3 * HOUR)).not.toThrow();
    deployed(1, NOW - 3 * HOUR);
    expect(check(2, NOW - 2 * HOUR)).toThrow('Upload it again');
    expect(check(3, NOW - HOUR)).not.toThrow();
  });

  it('one from the future is refused, because nothing newer would be accepted after it', () => {
    // Clocks differ a little. More than that would refuse the uploads of all others
    expect(check(1, NOW + 5 * 60_000)).not.toThrow();
    expect(check(1, NOW + 5 * 60_000 + 1)).toThrow('clocks');
    expect(check(1, NOW + 5 * 60_000 + 1)).toThrow('2027-01-15T00:05:00.001Z');
  });

  it('says when both were signed, because a clock can be wrong', () => {
    deployed(1, NOW);
    expect(check(2, NOW - 1)).toThrow('2027-01-14T23:59:59.999Z');
    expect(check(2, NOW - 1)).toThrow('2027-01-15T00:00:00.000Z');
  });

  it('a record that cannot be read refuses as well', () => {
    mkdirSync(join(dir, 'signed-history.json'));
    expect(check(1, NOW)).toThrow();
  });

  it('touchHistory changes nothing, and fails where a deploy could not be recorded', () => {
    touchHistory(dir);
    deployed(1, NOW);
    const file = join(dir, 'signed-history.json');
    const before = readFileSync(file, 'utf-8');
    touchHistory(dir);
    expect(readFileSync(file, 'utf-8')).toBe(before);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    mkdirSync(`${file}.tmp`);
    expect(() => touchHistory(dir)).toThrow();
  });

  it.each(['', '{', 'null', '[]', '{"newest":1}', '{"newest":"1","deployed":[]}'])(
    'a damaged record (%j) refuses, instead of accepting everything',
    (text) => {
      writeFileSync(join(dir, 'signed-history.json'), text);
      expect(check(1, NOW)).toThrow('is damaged');
    }
  );

  it('the record does not grow without end, and keeps the latest', () => {
    const shas = Array.from({ length: 500 }, (_, i) => artifact(i, 0).sha256);
    const record = { newest: NOW - HOUR, deployed: shas };
    writeFileSync(join(dir, 'signed-history.json'), JSON.stringify(record));
    expect(check(0, 1)).not.toThrow();
    for (const id of [500, 501]) deployed(id, NOW - HOUR + id);
    for (const id of [0, 1]) expect(check(id, 1)).toThrow('Upload it again');
    for (const id of [2, 499, 501]) expect(check(id, 1)).not.toThrow();
  });
});
