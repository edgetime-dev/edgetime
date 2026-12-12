import { base64urlDecode, base64urlEncode } from './encoding.ts';

/**
 * Short-lived HMAC-SHA256 seals for values passed between services, such as an identity handed
 * from one Worker to another over RPC. A seal binds a JSON value to an audience and an expiry, so
 * a caller cannot substitute a different value or replay a seal meant for another audience.
 *
 * Format: `v1.BASE64URL(JSON {aud, exp, value}).BASE64URL(MAC)`, where the MAC covers
 * `v1.PAYLOAD`. The value is signed, not encrypted.
 */

/** A secret string, or an object that resolves one, such as a secret-store client. */
export type SealKey = string | { get(): Promise<string> };

const MAX_SEAL_LENGTH = 16_384;
const MAX_CACHED_KEYS = 16;
const encoder = new TextEncoder();
/** Imported keys by secret. Importing is the expensive step, and secrets are few and long-lived. */
const imported = new Map<string, Promise<CryptoKey>>();

/** How long a secret read through `get()` is reused before it is read again. */
const SECRET_REUSE_MS = 60_000;
/**
 * Secrets read through `get()`, by the object that read them. Weakly held, so an object that is
 * no longer used takes its secret with it. Only settled values are kept: a read in progress is
 * never shared, since a Worker cannot wait on work another request started.
 */
const resolved = new WeakMap<object, { value: string; until: number }>();

/** How long a `get()` has to answer. A secret store that hangs must not hang every request. */
const SECRET_READ_MS = 5000;

/** The secret a `get()` resolves to, or a rejection when it throws or takes too long. */
async function read(key: { get(): Promise<string> }): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Secret was not read within ${SECRET_READ_MS} ms`)),
      SECRET_READ_MS,
    );
  });
  try {
    // Called inside the promise chain, so a `get()` that throws synchronously is a rejection.
    return await Promise.race([Promise.resolve().then(() => key.get()), late]);
  } finally {
    clearTimeout(timer);
  }
}

function assertLength(value: unknown): asserts value is string {
  // A floor, not a target: 32 random bytes are 43 characters in base64 and 64 in hex.
  if (typeof value !== 'string' || value.length < 32) {
    throw new Error('Secret must be at least 32 characters');
  }
}

/**
 * The secret behind a key. One read through `get()` is reused for up to a minute, so a seal or
 * session does not call the secret store every time; a rotated secret is picked up within that.
 * A `get()` that does not answer within five seconds fails the call.
 */
export async function resolveSecret(key: SealKey): Promise<string> {
  if (typeof key === 'string') {
    assertLength(key);
    return key;
  }
  const known = resolved.get(key);
  const now = Date.now();
  if (known && now < known.until) return known.value;
  const value = await read(key);
  assertLength(value);
  resolved.set(key, { value, until: now + SECRET_REUSE_MS });
  return value;
}

/** Refuses a secret that is given directly and too short, before any token is looked at. */
export function assertSecrets(keys: readonly (SealKey | undefined)[]): void {
  const [primary] = keys;
  const usable =
    typeof primary === 'string' ||
    (typeof primary === 'object' && primary !== null && typeof primary.get === 'function');
  // An unset variable is the usual cause, and it must not pass for "no valid tokens".
  if (!usable) throw new TypeError('A secret is required: a string, or an object with get()');
  for (const key of keys) {
    if (typeof key === 'string' && key.length < 32) {
      throw new Error('Secret must be at least 32 characters');
    }
  }
}

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = imported.get(secret);
  if (!key) {
    if (imported.size >= MAX_CACHED_KEYS) imported.clear();
    key = crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    );
    imported.set(secret, key);
  }
  return key;
}

function assertAudience(audience: unknown): void {
  if (typeof audience !== 'string' || audience === '') {
    throw new TypeError('A seal needs an audience: a non-empty string');
  }
}

/** Seals `value` for `audience` until `expires` (Unix seconds). */
export async function seal(
  key: SealKey,
  audience: string,
  value: unknown,
  expires: number,
): Promise<string> {
  assertSecrets([key]);
  assertAudience(audience);
  if (!Number.isFinite(expires)) throw new RangeError('Seal expiry must be a time in Unix seconds');
  const payload = JSON.stringify({ aud: audience, exp: expires, value });
  const body = `v1.${base64urlEncode(encoder.encode(payload))}`;
  // 44 characters hold the separator and the MAC. A longer seal could never be opened.
  if (body.length + 44 > MAX_SEAL_LENGTH) {
    throw new RangeError('Value is too large to seal');
  }
  const mac = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(await resolveSecret(key)),
    encoder.encode(body),
  );
  return `${body}.${base64urlEncode(new Uint8Array(mac))}`;
}

/**
 * Returns the sealed value when the MAC verifies under `key` or any `previous` key, the audience
 * matches and the seal has not expired; `undefined` otherwise. List retired keys in `previous`
 * while rotating so seals issued under them still open.
 */
export async function unseal<T>(
  sealed: unknown,
  audience: string,
  key: SealKey,
  previous: readonly (SealKey | undefined)[] = [],
  now: number = Math.floor(Date.now() / 1000),
): Promise<T | undefined> {
  // Checked first, so a bad key fails every call and not only the ones that reach it.
  assertSecrets([key, ...previous]);
  assertAudience(audience);
  // A clock that is not a number would compare false and let an expired seal through.
  if (!Number.isFinite(now)) throw new RangeError('The current time must be a number');
  if (typeof sealed !== 'string' || sealed.length > MAX_SEAL_LENGTH) return undefined;
  const parts = sealed.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return undefined;
  const payload = base64urlDecode(parts[1]!);
  const mac = base64urlDecode(parts[2]!);
  if (!payload || !mac) return undefined;

  const body = encoder.encode(`v1.${parts[1]}`);
  let verified = false;
  for (const candidate of [key, ...previous]) {
    if (candidate === undefined) continue;
    const hmac = await hmacKey(await resolveSecret(candidate));
    if (await crypto.subtle.verify('HMAC', hmac, mac, body)) {
      verified = true;
      break;
    }
  }
  if (!verified) return undefined;

  let parsed: { aud?: unknown; exp?: unknown; value?: T };
  try {
    parsed = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return undefined;
  }
  if (parsed.aud !== audience || typeof parsed.exp !== 'number' || parsed.exp <= now) {
    return undefined;
  }
  return parsed.value;
}
