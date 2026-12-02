import { createPublicKey, KeyObject } from 'node:crypto';

export function trustedPublicKey(value) {
  const key = value instanceof KeyObject ? value : fromPem(value);
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') throw new Error('INVALID_TRUSTED_PUBLIC_KEY');
  return key;
}

function fromPem(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 16384
    || !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\r?\n?$/.test(value)) throw new Error('INVALID_TRUSTED_PUBLIC_KEY');
  return createPublicKey(value);
}
