import { HttpError } from '@edgetime/http';
import type { AppTypes, Context, Middleware } from '@edgetime/router';
import {
  type CryptoKey,
  createRemoteJWKSet,
  errors,
  type JWK,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
} from 'jose';
import {
  type AuthInfo,
  type BearerChallenge,
  bearerToken,
  scopesOf,
  unauthorized,
} from './bearer.ts';
import { isCanonicalCompact } from './encoding.ts';

export type { JWTPayload } from 'jose';

export interface JwtVerifierOptions {
  /**
   * Where verification keys come from: a JWKS endpoint, a shared secret (HS256), a single public
   * key, or a custom jose key resolver. The key source is fixed here and never taken from a token.
   * A resolver that throws is treated as an outage (503); to refuse a token whose key it does not
   * know, it should throw jose's `JWKSNoMatchingKey`.
   */
  keys:
    | { jwksUrl: string | URL }
    | { secret: string | Uint8Array }
    | { key: CryptoKey | JWK }
    | JWTVerifyGetKey;
  /** Expected `iss`. Required: a token from any other issuer is rejected. */
  issuer: string | string[];
  /** Expected `aud`. Required: a token minted for another service is rejected. */
  audience: string | string[];
  /**
   * Accepted signature algorithms. Defaults to `HS256` for a shared secret and to
   * `RS256`, `ES256` and `EdDSA` otherwise.
   */
  algorithms?: string[];
  /**
   * Expected `typ` header, such as `at+jwt`. Not checked unless set. Set it when the issuer also
   * signs other kinds of token for the same audience, such as ID tokens, so one of those cannot
   * be presented as an access token.
   */
  typ?: string;
  /** Claims that must be present. `exp` and `sub` always are. */
  requiredClaims?: string[];
  /** Allowed clock skew in seconds. Defaults to 5. */
  clockTolerance?: number;
  /** Tokens longer than this are rejected before any parsing. Defaults to 8192 characters. */
  maxTokenLength?: number;
  /**
   * The oldest token accepted, measured from its `iat`, in seconds or as a jose duration such as
   * `'1h'`. When set, `iat` is required. Defaults to no limit beyond `exp`.
   */
  maxTokenAge?: number | string;
}

/** Marks a failure of the key source, as opposed to a failure of the token. */
class KeySourceError extends Error {
  constructor(cause: unknown) {
    super('Signing key lookup failed', { cause });
    this.name = 'KeySourceError';
  }
}

/**
 * Wraps a key resolver so its own failures can be told from verification failures. "No key
 * matches this token" is passed through: the token chose the key ID, so that is a bad token.
 */
function fromKeySource(resolver: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await resolver(header, token);
    } catch (error) {
      if (
        error instanceof errors.JWKSNoMatchingKey ||
        error instanceof errors.JWKSMultipleMatchingKeys
      ) {
        throw error;
      }
      throw new KeySourceError(error);
    }
  };
}

/** The durations jose understands; anything else would fail every token instead of start-up. */
const DURATION =
  /^\d+(?:\.\d+)? ?(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)$/i;

function assertExpected(name: string, value: unknown): void {
  const values = Array.isArray(value) ? value : [value];
  if (
    values.length === 0 ||
    !values.every((item) => typeof item === 'string' && item.trim() !== '')
  ) {
    throw new TypeError(`JWT ${name} must be a non-empty string or a non-empty list of them`);
  }
}

/**
 * Verifies a token and returns its claims. Throws a 401 {@link HttpError} for a token that fails
 * verification and a 503 when the signing keys cannot be fetched.
 */
export type JwtVerifier = (token: string) => Promise<JWTPayload>;

/**
 * Builds a verifier. Create it once per isolate (at module scope, or with `perEnv` when it depends
 * on bindings) so the JWKS is fetched and cached once rather than per request.
 */
export function createJwtVerifier(
  options: JwtVerifierOptions,
  challenge: BearerChallenge = {},
): JwtVerifier {
  const { keys } = options;
  // jose skips a check whose option is undefined, so an unset variable must not get this far.
  assertExpected('issuer', options.issuer);
  assertExpected('audience', options.audience);
  // Each of these would otherwise be found out one token at a time, as a 401 for every caller.
  const strings = (name: string, value: unknown): void => {
    const ok =
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((item) => typeof item === 'string' && item !== '');
    if (!ok) throw new TypeError(`JWT ${name} must be a non-empty list of strings`);
  };
  if (options.algorithms !== undefined) {
    strings('algorithms', options.algorithms);
    for (const algorithm of options.algorithms) {
      // Algorithm names are case-sensitive, and `none` means no signature at all.
      if (!/^[A-Z][A-Za-z0-9-]*$/.test(algorithm)) {
        throw new TypeError(`JWT algorithm is not a known name: ${algorithm}`);
      }
    }
  }
  if (options.requiredClaims !== undefined) strings('requiredClaims', options.requiredClaims);
  if (options.typ !== undefined && (typeof options.typ !== 'string' || options.typ === '')) {
    throw new TypeError('JWT typ must be a non-empty string');
  }
  if (typeof keys !== 'function' && (typeof keys !== 'object' || keys === null)) {
    throw new TypeError('JWT keys must be a key source');
  }
  let symmetric = false;
  let resolve: JWTVerifyGetKey | CryptoKey | JWK | Uint8Array;
  if (typeof keys === 'function') {
    resolve = fromKeySource(keys);
  } else if ('jwksUrl' in keys) {
    const url = new URL(keys.jwksUrl);
    // Keys fetched over plain HTTP could be replaced in transit; a local address is the exception.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
      throw new TypeError(`JWT jwksUrl must be an https URL: ${url.href}`);
    }
    resolve = fromKeySource(createRemoteJWKSet(url));
  } else if ('secret' in keys) {
    symmetric = true;
    const bytes =
      typeof keys.secret === 'string' ? new TextEncoder().encode(keys.secret) : keys.secret;
    if (bytes.byteLength < 32) throw new Error('JWT secret must be at least 32 bytes');
    resolve = bytes;
  } else if ('key' in keys && typeof keys.key === 'object' && keys.key !== null) {
    resolve = keys.key;
  } else {
    throw new TypeError('JWT keys must be one of jwksUrl, secret, key or a resolver function');
  }

  const { maxTokenAge } = options;
  if (
    maxTokenAge !== undefined &&
    !(typeof maxTokenAge === 'number' && maxTokenAge > 0 && Number.isFinite(maxTokenAge)) &&
    !(typeof maxTokenAge === 'string' && DURATION.test(maxTokenAge))
  ) {
    throw new TypeError('JWT maxTokenAge must be a positive number of seconds or a duration');
  }
  const verifyOptions = {
    issuer: options.issuer,
    audience: options.audience,
    algorithms: options.algorithms ?? (symmetric ? ['HS256'] : ['RS256', 'ES256', 'EdDSA']),
    clockTolerance: options.clockTolerance ?? 5,
    requiredClaims: [
      ...new Set([
        'exp',
        'sub',
        ...(maxTokenAge === undefined ? [] : ['iat']),
        ...(options.requiredClaims ?? []),
      ]),
    ],
    ...(options.typ === undefined ? {} : { typ: options.typ }),
    ...(maxTokenAge === undefined ? {} : { maxTokenAge }),
  };

  const maxTokenLength = options.maxTokenLength ?? 8192;
  // A value jose would reject per token must fail here, not turn every token into a 401.
  if (!(maxTokenLength > 0)) throw new RangeError('JWT maxTokenLength must be a positive number');
  if (!(verifyOptions.clockTolerance >= 0) || !Number.isFinite(verifyOptions.clockTolerance)) {
    throw new RangeError('JWT clockTolerance must be zero or a positive number of seconds');
  }

  return async (token) => {
    if (token.length > maxTokenLength || !isCanonicalCompact(token)) {
      throw unauthorized({ ...challenge, error: 'invalid_token' }, 'Invalid token');
    }
    try {
      const { payload } =
        typeof resolve === 'function'
          ? await jwtVerify(token, resolve, verifyOptions)
          : await jwtVerify(token, resolve, verifyOptions);
      return payload;
    } catch (thrown) {
      // The token cannot be judged when the keys cannot be fetched or read: that is an outage,
      // not a bad token, and must not make clients discard good credentials. Only a failure of
      // the key source itself counts, so nothing a token contains can produce it.
      if (thrown instanceof KeySourceError) {
        throw new HttpError(503, { detail: 'Signing keys are unavailable', cause: thrown.cause });
      }
      const cause = thrown;
      // jose raises a plain TypeError when a token names an algorithm the key cannot be used
      // with. That is the token's fault.
      if (cause instanceof errors.JOSEError || cause instanceof TypeError) {
        const failed = unauthorized({ ...challenge, error: 'invalid_token' }, 'Invalid token');
        failed.cause = cause;
        throw failed;
      }
      throw cause;
    }
  };
}

export interface JwtAuthOptions<T extends AppTypes> {
  /**
   * Resolves the verifier for a request. Return one built at module scope, or one memoized per
   * environment with `perEnv` when its settings come from bindings.
   */
  verifier: (c: Context<T>) => JwtVerifier;
  /** Where the token is read from. Defaults to the `Authorization: Bearer` header. */
  token?: (c: Context<T>) => string | undefined;
  /** Sent in `WWW-Authenticate` when the token is missing. */
  challenge?: BearerChallenge;
  /**
   * Picks the caller's identifier from verified claims. Defaults to `sub`. Use it for issuers
   * that identify some callers by another claim. A missing or empty result is answered with 401.
   */
  subject?: (claims: JWTPayload) => string | undefined;
  /**
   * Asked, once a token has verified, whether it has been revoked since: usually a lookup of its
   * `jti` or its subject in a store. Only `false` lets the request through; any other answer is
   * a 401. A check that throws leaves the token unjudged and answers 503.
   */
  revoked?: (claims: JWTPayload, c: Context<T>) => boolean | Promise<boolean>;
}

/**
 * Requires a valid JWT and stores the caller as the `auth` var. Declare `auth: AuthInfo` in the
 * application's vars to read it with `c.get('auth')`.
 */
export function jwtAuth<T extends AppTypes = AppTypes>(options: JwtAuthOptions<T>): Middleware<T> {
  if (typeof options?.verifier !== 'function') {
    throw new TypeError('jwtAuth needs a verifier function');
  }
  for (const name of ['token', 'subject', 'revoked'] as const) {
    if (options[name] !== undefined && typeof options[name] !== 'function') {
      throw new TypeError(`jwtAuth ${name} must be a function`);
    }
  }
  const invalid = (): HttpError =>
    unauthorized({ ...options.challenge, error: 'invalid_token' }, 'Invalid token');
  return async (c, next) => {
    // Each callback fails closed. A token reader or subject picker that throws leaves the caller
    // unauthenticated (401); a verifier that cannot be resolved, or a revocation check that
    // throws, leaves the token unjudged (503).
    let token: unknown;
    try {
      token = options.token ? options.token(c) : bearerToken(c.req);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const failed = unauthorized(options.challenge);
      failed.cause = error;
      throw failed;
    }
    // Anything but a non-empty string is a missing token, whatever a custom reader returned.
    if (typeof token !== 'string' || token === '') throw unauthorized(options.challenge);
    let verify: JwtVerifier;
    try {
      verify = options.verifier(c);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, { detail: 'Token verification is unavailable', cause: error });
    }
    if (typeof verify !== 'function') {
      throw new HttpError(503, { detail: 'Token verification is unavailable' });
    }
    const claims = await verify(token);
    if (options.revoked) {
      let revoked: unknown;
      try {
        revoked = await options.revoked(claims, c);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, { detail: 'Token verification is unavailable', cause: error });
      }
      if (revoked !== false) throw invalid();
    }
    let subject: unknown;
    try {
      subject = options.subject ? options.subject(claims) : claims.sub;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const failed = invalid();
      failed.cause = error;
      throw failed;
    }
    if (typeof subject !== 'string' || subject === '') throw invalid();
    const auth: AuthInfo = { subject, scopes: scopesOf(claims), claims };
    (c as unknown as Context<{ vars: { auth: AuthInfo } }>).set('auth', auth);
    return next();
  };
}
