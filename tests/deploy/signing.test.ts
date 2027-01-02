import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  fingerprint,
  generateKeys,
  parseSignKey,
  parseVerifyKeys,
  signArtifact,
  verifyArtifact,
} from '../../src/deploy/signing.js';

const NOW = Date.UTC(2027, 0, 15);
const artifact = { sha256: 'ab'.repeat(32), sizeBytes: 1234 };
const mine = generateKeys('web');
const trusted = parseVerifyKeys(mine.verifyKey);
const signed = signArtifact(mine.signKey, artifact, NOW);

/** An envelope with another note, but the signature that came with the first one. */
function withNote(envelope: string, change: (note: Record<string, unknown>) => object): string {
  const [note, signature] = envelope.split('.');
  const changed = change(JSON.parse(Buffer.from(note, 'base64url').toString()));
  return `${Buffer.from(JSON.stringify(changed)).toString('base64url')}.${signature}`;
}

/** A valid signature by our own key for any text. */
function signText(text: string, prefix = 'orkify-deploy-v1\n'): string {
  const seed = Buffer.from(mine.signKey.split(':')[2], 'base64url');
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const signature = sign(null, Buffer.from(prefix + text), key);
  return `${Buffer.from(text).toString('base64url')}.${signature.toString('base64url')}`;
}
const note = (change: object = {}) =>
  JSON.stringify({ v: 1, name: 'web', ...artifact, signedAt: NOW, ...change });

describe('signing keys', () => {
  it('have a name, and a form that tells which one is secret', () => {
    expect(mine.signKey).toMatch(/^orkify-sign:web:[\w-]{43}$/);
    expect(mine.verifyKey).toMatch(/^orkify-verify:web:[\w-]{43}$/);
    expect(generateKeys('web').signKey).not.toBe(mine.signKey);
  });

  it.each(['', 'a b', 'a:b', 'Web', '../x', '-x', 'a'.repeat(65), 'ä', 'a\n'])(
    'cannot be named %j',
    (name) => expect(() => generateKeys(name)).toThrow('name')
  );

  it('belong together: the public key is that of the private one', () => {
    expect(parseSignKey(mine.signKey).fingerprint).toBe(trusted[0].fingerprint);
    expect(trusted[0].fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(fingerprint(Buffer.alloc(32))).not.toBe(trusted[0].fingerprint);
  });

  it('can be listed with commas, spaces and line breaks', () => {
    const next = generateKeys('web');
    const keys = parseVerifyKeys(` ${mine.verifyKey},${next.verifyKey}\n`);
    expect(keys.map((k) => k.name)).toEqual(['web', 'web']);
    expect(keys[0].fingerprint).not.toBe(keys[1].fingerprint);
  });

  it.each([
    ['', 'no key'],
    [' , ', 'no key'],
    ['orkify-verify:web', 'not a public key'],
    ['orkify-verify:web:AAAA', 'not a public key'],
    ['orkify-verify:We b:x', 'not a public key'],
    [`${mine.verifyKey}A`, 'not a public key'],
    [`${mine.verifyKey}:x`, 'not a public key'],
    // One wrong entry must not be skipped: somebody would believe that it counts
    [`${mine.verifyKey},nonsense`, 'not a public key'],
    [Array.from({ length: 11 }, () => mine.verifyKey).join(), 'at most 10'],
  ])('%j is refused as a public key', (value, reason) => {
    expect(() => parseVerifyKeys(value)).toThrow(reason);
  });

  it('a private key in the place of the public one is named, but not printed', () => {
    const parse = () => parseVerifyKeys(mine.signKey);
    expect(parse).toThrow('private key');
    expect(parse).not.toThrow(mine.signKey.split(':')[2]);
  });

  it.each(['', 'nonsense', 'orkify-sign:web:AAAA', mine.verifyKey])(
    '%j is refused as a private key, without printing it',
    (value) => {
      expect(() => parseSignKey(value)).toThrow('private key');
      if (value) expect(() => parseSignKey(value)).not.toThrow(value);
    }
  );

  it('a private key may end with a line break, as in a file', () => {
    expect(parseSignKey(`${mine.signKey}\n`).name).toBe('web');
  });
});

describe('a signed artifact', () => {
  it('is accepted with the key that signed it', () => {
    const result = verifyArtifact(signed, trusted);
    expect(result).toEqual({ ...artifact, signedAt: NOW, key: trusted[0] });
  });

  it('is accepted with one of several keys, while a key is replaced', () => {
    const keys = parseVerifyKeys(`${generateKeys('web').verifyKey},${mine.verifyKey}`);
    expect(verifyArtifact(signed, keys).key.fingerprint).toBe(trusted[0].fingerprint);
  });

  it('uses plain Ed25519, so that others can check it as well', () => {
    const [text, signature] = signed.split('.').map((part) => Buffer.from(part, 'base64url'));
    const raw = Buffer.from(mine.verifyKey.split(':')[2], 'base64url');
    const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    const data = Buffer.concat([Buffer.from('orkify-deploy-v1\n'), text]);
    expect(verify(null, data, key, signature)).toBe(true);
  });

  it.each([
    ['another file', { sha256: 'cd'.repeat(32) }],
    ['another size', { sizeBytes: 1 }],
    ['another time', { signedAt: NOW + 1 }],
    ['another project', { name: 'shop' }],
  ])('is refused with %s', (_, change) => {
    const forged = withNote(signed, (n) => ({ ...n, ...change }));
    expect(() => verifyArtifact(forged, trusted)).toThrow('signature');
  });

  it('is refused when somebody else signed it, also under the same name', () => {
    const other = signArtifact(generateKeys('web').signKey, artifact, NOW);
    expect(() => verifyArtifact(other, trusted)).toThrow('fits none of the keys');
  });

  it('is refused under another name, also with the same key material', () => {
    const renamed = parseVerifyKeys(mine.verifyKey.replace(':web:', ':shop:'));
    expect(() => verifyArtifact(signed, renamed)).toThrow('for "web"');
  });

  it('is accepted when the same key is there under two names', () => {
    const keys = parseVerifyKeys(`${mine.verifyKey.replace(':web:', ':shop:')},${mine.verifyKey}`);
    expect(verifyArtifact(signed, keys).key.name).toBe('web');
  });

  it.each([undefined, null, ''])('is refused without a signature: %j', (envelope) => {
    expect(() => verifyArtifact(envelope, trusted)).toThrow('not signed');
  });

  it.each([
    'x',
    '.',
    'a.b',
    `${signed}.x`,
    `${signed} `,
    `${signed}=`,
    `.${signed.split('.')[1]}`,
    `${signed.split('.')[0]}.`,
    'A'.repeat(5000),
    42,
    {},
    [signed],
  ])('is refused with a damaged signature: %j', (envelope) => {
    expect(() => verifyArtifact(envelope, trusted)).toThrow('signature');
  });

  it('is refused when no key is trusted', () => {
    expect(() => verifyArtifact(signed, [])).toThrow('fits none of the keys');
  });

  // The signature is right in all of these
  it.each([
    ['another version of the format', note({ v: 2 })],
    ['no time', note({ signedAt: undefined })],
    ['a time that is text', note({ signedAt: String(NOW) })],
    ['a negative size', note({ sizeBytes: -1 })],
    ['a checksum that is none', note({ sha256: '../../x' })],
    ['a checksum in capitals', note({ sha256: 'AB'.repeat(32) })],
    ['no object', '1'],
    ['null', 'null'],
    ['no JSON', '{'],
  ])('is refused with %s', (_, text) => {
    expect(() => verifyArtifact(signText(text), trusted)).toThrow('signature');
  });

  it('is refused when it is far longer than ours, before any of it is checked', () => {
    const long = signText(note({ padding: 'x'.repeat(3000) }));
    expect(() => verifyArtifact(long, trusted)).toThrow('is damaged');
  });

  it('is refused when the key signed the same text for another purpose', () => {
    expect(verifyArtifact(signText(note()), trusted).signedAt).toBe(NOW);
    expect(() => verifyArtifact(signText(note(), ''), trusted)).toThrow('fits none of the keys');
  });
});

it('a key can be written in one way only', () => {
  // 43 characters are 258 bits, two more than a key has
  const key = 'orkify-verify:web:kcPdLNhbDS-p9Ruk5SyEnhjfq0aH7IkUSXnTkEV-sAw';
  expect(parseVerifyKeys(key)).toHaveLength(1);
  for (const last of 'xyz') {
    expect(() => parseVerifyKeys(key.slice(0, -1) + last)).toThrow('is not a public key');
  }
});
