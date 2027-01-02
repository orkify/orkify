import { describe, expect, it } from 'vitest';
import { deployCommandProblem } from '../../src/config/schema.js';

const command = {
  type: 'deploy',
  deployId: '0b0f4c1e-7a51-4a53-9d0c-3f1f6b1f2a10',
  targetId: '5a3c7a80-52a3-4a8e-8f0e-0a7d9f0c1b22',
  artifactId: 'c2f9e1d4-1b7a-4f3e-a9d6-7e5b8c0d3f44',
  version: 12,
  sha256: '0123456789abcdef'.repeat(4),
  sizeBytes: 1024,
  downloadToken: 'dtok_x',
  downloadUrl: 'https://storage.example/artifact.tar.gz?X-Amz-Signature=abc',
  deployConfig: { install: 'npm ci' },
};

describe('deployCommandProblem', () => {
  it.each([
    ['the dashboard', {}],
    ['a newer dashboard', { future: 1 }],
    ['a dashboard that knows signatures', { signature: 'note.signature' }],
    ['the same, for an unsigned artifact', { signature: null }],
    ['a restore', { deployId: 'restore-12', targetId: 'restore', downloadToken: '' }],
    [
      'deploy local',
      {
        deployId: 'local-1767000000',
        targetId: 'local',
        artifactId: 'local-1767000000',
        sha256: '',
        sizeBytes: 0,
        downloadUrl: '',
      },
    ],
    ['the integration tests', { deployId: 'd', targetId: 't', artifactId: '10000000-artifact' }],
    ['a local dashboard', { downloadUrl: 'http://127.0.0.1:4000/download/1' }],
  ])('accepts a command from %s', (_, fields) => {
    expect(deployCommandProblem({ ...command, ...fields })).toBeNull();
  });

  const ids = [
    '',
    '.',
    '..',
    '../../x',
    'a/b',
    'a\\b',
    'a..b',
    'a\nb',
    'a\n',
    '-rf',
    'a b',
    1,
    null,
  ];
  it.each([
    ['deployId', [...ids, 'a'.repeat(129)]],
    ['targetId', [...ids, 'a'.repeat(129)]],
    ['artifactId', [...ids, 'a'.repeat(129)]],
    ['version', [0, -1, 1.5, 2 ** 53, Infinity, NaN, '1', '../1', null, undefined]],
    ['sha256', ['', 'abc', 'g'.repeat(64), 'a'.repeat(65), `${'a'.repeat(64)}\n`, null, undefined]],
    ['sizeBytes', [-1, 1.5, '1', null, undefined]],
    ['signature', [1, {}, 'a'.repeat(2049)]],
    ['downloadUrl', ['file:///etc/passwd', 'ftp://a/b', '/x', 'x', 1, null, undefined]],
  ])('refuses a wrong %s', (field, values) => {
    for (const value of values) {
      expect(deployCommandProblem({ ...command, [field]: value }), String(value)).toBe(
        `invalid ${field}`
      );
    }
  });

  it('names every wrong field once, never its value', () => {
    expect(deployCommandProblem({ ...command, version: '\x1b[2J', artifactId: '\x1b[2J' })).toBe(
      'invalid artifactId, version'
    );
    expect(deployCommandProblem(null)).toBe('not an object');
    expect(deployCommandProblem('\x1b[2J')).toBe('not an object');
  });
});
