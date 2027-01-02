import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
  verify,
} from 'node:crypto';
import { z } from 'zod';

/**
 * Signed artifacts. Whoever builds the artifact signs its checksum, and the server
 * checks that with a public key of its own. The dashboard in between cannot make a
 * signature, so it cannot bring other code to the server. orkify.yml is a part of the
 * artifact, and with it the commands and processes.
 */

/** Signed as well, so that a signature for another purpose is never one for a deploy. */
const PURPOSE = Buffer.from('orkify-deploy-v1\n');
const MAX_KEYS = 10;
const MAX_ENVELOPE = 2048;

export const SIGN_KEY_PREFIX = 'orkify-sign:';
const KEY = /^orkify-(sign|verify):([^:]*):([\w-]{43})$/;
const ENVELOPE = /^([\w-]+)\.([\w-]{86})$/;
const isName = (name: string) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name);

// What Node.js expects around the 32 bytes of an Ed25519 key
const PRIVATE_DER = Buffer.from('302e020100300506032b657004220420', 'hex');
const PUBLIC_DER = Buffer.from('302a300506032b6570032100', 'hex');

export interface VerifyKey {
  /** Which project the key is for. It is part of what is signed. */
  name: string;
  fingerprint: string;
  key: KeyObject;
}

export interface SignedArtifact {
  sha256: string;
  sizeBytes: number;
  /** Milliseconds since 1970, by the clock of the machine that signed it. */
  signedAt: number;
}

const noteSchema = z.object({
  v: z.literal(1),
  name: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sizeBytes: z.number().int().positive(),
  signedAt: z.number().int().positive(),
});

/** Short form of a public key, to compare it by eye. */
export function fingerprint(publicKey: Buffer): string {
  return `SHA256:${createHash('sha256').update(publicKey).digest('base64').replace(/=+$/, '')}`;
}

const rawPublicKey = (key: KeyObject) =>
  key.export({ format: 'der', type: 'spki' }).subarray(PUBLIC_DER.length);

function splitKey(kind: 'sign' | 'verify', value: string): null | { name: string; raw: Buffer } {
  const match = KEY.exec(value);
  if (match?.[1] !== kind || !isName(match[2])) return null;
  const raw = Buffer.from(match[3], 'base64url');
  return raw.toString('base64url') === match[3] ? { name: match[2], raw } : null;
}

export function generateKeys(name: string): { signKey: string; verifyKey: string } {
  if (!isName(name)) {
    throw new Error(
      'The name of a key has up to 64 characters: a-z, 0-9, dots, dashes and underscores'
    );
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(PRIVATE_DER.length);
  return {
    signKey: `${SIGN_KEY_PREFIX}${name}:${seed.toString('base64url')}`,
    verifyKey: `orkify-verify:${name}:${rawPublicKey(publicKey).toString('base64url')}`,
  };
}

/** Never says what the value was: it can be a private key with a typo. */
export function parseSignKey(value: string): VerifyKey {
  const parts = splitKey('sign', value.trim());
  if (!parts) throw new Error('This is not a private key of "orkify deploy keygen"');
  const der = Buffer.concat([PRIVATE_DER, parts.raw]);
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  return { name: parts.name, key, fingerprint: fingerprint(rawPublicKey(createPublicKey(key))) };
}

/** Whether there is a private key in a file. Text about keys is none. */
export function containsSignKey(content: Buffer): boolean {
  let at = content.indexOf(SIGN_KEY_PREFIX);
  while (at !== -1) {
    const text = content.toString('latin1', at, at + SIGN_KEY_PREFIX.length + 64 + 1 + 43);
    if (/^orkify-sign:[a-z0-9._-]{1,64}:[\w-]{43}/.test(text)) return true;
    at = content.indexOf(SIGN_KEY_PREFIX, at + 1);
  }
  return false;
}

/** Throws if a single one is wrong, because somebody relies on it. */
export function parseVerifyKeys(value: string): VerifyKey[] {
  const entries = value.split(/[\s,]+/).filter(Boolean);
  if (entries.length === 0) throw new Error('no key given');
  if (entries.length > MAX_KEYS) throw new Error(`at most ${MAX_KEYS} keys can be used`);
  return entries.map((entry, i) => {
    if (entry.startsWith(SIGN_KEY_PREFIX)) {
      throw new Error(`key ${i + 1} is the private key. The server needs the public one`);
    }
    const parts = splitKey('verify', entry);
    if (!parts) throw new Error(`key ${i + 1} is not a public key of "orkify deploy keygen"`);
    const der = Buffer.concat([PUBLIC_DER, parts.raw]);
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    return { name: parts.name, key, fingerprint: fingerprint(parts.raw) };
  });
}

/** `<note>.<signature>`, both base64url. The note is JSON, see `noteSchema`. */
export function signArtifact(
  signKey: string,
  { sha256, sizeBytes }: Omit<SignedArtifact, 'signedAt'>,
  signedAt = Date.now()
): string {
  const { name, key } = parseSignKey(signKey);
  const note = Buffer.from(JSON.stringify({ v: 1, name, sha256, sizeBytes, signedAt }));
  const signature = sign(null, Buffer.concat([PURPOSE, note]), key);
  return `${note.toString('base64url')}.${signature.toString('base64url')}`;
}

/** What was signed, and with which of the keys. Throws if it was none of them. */
export function verifyArtifact(
  envelope: unknown,
  keys: VerifyKey[]
): SignedArtifact & { key: VerifyKey } {
  if (envelope === undefined || envelope === null || envelope === '') {
    throw new Error('Refused: the artifact is not signed. Upload it again with a signing key');
  }
  const match =
    typeof envelope === 'string' && envelope.length <= MAX_ENVELOPE
      ? ENVELOPE.exec(envelope)
      : null;
  if (!match) throw new Error('Refused: the signature is damaged');
  const [note, signature] = [match[1], match[2]].map((part) => Buffer.from(part, 'base64url'));

  // Nothing of the note is used before this
  const data = Buffer.concat([PURPOSE, note]);
  const fitting = keys.filter((candidate) => verify(null, data, candidate.key, signature));
  if (fitting.length === 0) {
    throw new Error('Refused: the signature fits none of the keys that this server trusts');
  }

  let content: unknown;
  try {
    content = JSON.parse(note.toString());
  } catch {
    // Refused below
  }
  const result = noteSchema.safeParse(content);
  if (!result.success) {
    throw new Error('Refused: the signature has a form that this version of orkify does not know');
  }
  const { name, sha256, sizeBytes, signedAt } = result.data;
  const key = fitting.find((candidate) => candidate.name === name);
  if (!key) {
    throw new Error(
      `Refused: the signature is for "${name.slice(0, 64)}", not for "${fitting[0].name}"`
    );
  }
  return { sha256, sizeBytes, signedAt, key };
}
