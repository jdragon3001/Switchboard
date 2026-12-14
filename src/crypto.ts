// All cryptography goes through Web Crypto, which Workers and Node.js both provide.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Node has the native encoder and decoder only from version 25. They are far faster on megabytes, so they go first.
export function toB64(bytes: Uint8Array): string {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Reads standard and URL-safe base64, with or without padding. */
export function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const std = s.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (typeof Uint8Array.fromBase64 === 'function') return new Uint8Array(Uint8Array.fromBase64(std));
  const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(text: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))));
}

/** Constant-time string comparison, so response timing reveals nothing about a secret. */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export interface Keys {
  aes: CryptoKey;
  hmac: CryptoKey;
}

/** Derives the encryption key and the signing key from MASTER_KEY, so one secret yields two
 * independent keys and a cookie signature can never be used as ciphertext or the reverse. */
export async function deriveKeys(masterKeyB64: string): Promise<Keys> {
  const raw = fromB64(masterKeyB64);
  if (raw.length !== 32) throw new Error('MASTER_KEY must be 32 bytes, base64-encoded');
  const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const params = (info: string) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new Uint8Array(),
    info: enc.encode(info),
  });
  const aes = await crypto.subtle.deriveKey(
    params('switchboard/aes'),
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const hmac = await crypto.subtle.deriveKey(
    params('switchboard/hmac'),
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
  return { aes, hmac };
}

/** AES-256-GCM with a fresh 12-byte IV. `aad` binds the ciphertext to its row. */
export async function encrypt(
  keys: Keys,
  plaintext: string,
  aad: string,
): Promise<{ ciphertext: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
    keys.aes,
    enc.encode(plaintext),
  );
  return { ciphertext: b64url(new Uint8Array(ct)), iv: b64url(iv) };
}

export async function decrypt(keys: Keys, ciphertext: string, iv: string, aad: string): Promise<string> {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(iv), additionalData: enc.encode(aad) },
    keys.aes,
    fromB64(ciphertext),
  );
  return dec.decode(pt);
}

/** The same for a file's bytes. Standard base64, which the native encoder writes fastest. */
export async function encryptBytes(
  keys: Keys,
  bytes: Uint8Array<ArrayBuffer>,
  aad: string,
): Promise<{ ciphertext: string; iv: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
    keys.aes,
    bytes,
  );
  return { ciphertext: toB64(new Uint8Array(ct)), iv: b64url(iv) };
}

export async function decryptBytes(
  keys: Keys,
  ciphertext: string,
  iv: string,
  aad: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(iv), additionalData: enc.encode(aad) },
    keys.aes,
    fromB64(ciphertext),
  );
  return new Uint8Array(pt);
}

export async function hmac(keys: Keys, message: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', keys.hmac, enc.encode(message))));
}
