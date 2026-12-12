export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogFields = Record<string, unknown>;

export interface LogRecord extends LogFields {
  level: LogLevel;
  message: string;
  time: string;
}

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every record. Bind request-scoped values this way. */
  child(fields: LogFields): Logger;
}

export interface LoggerOptions {
  /** Records below this level are dropped. Defaults to `info`. */
  level?: LogLevel;
  /** Fields added to every record, such as service and version. */
  base?: LogFields;
  /**
   * Words that mark a field as sensitive. A field whose name contains one has its value replaced
   * with `[redacted]`, at any depth. Matching ignores case and punctuation, so `token` also covers
   * `access_token` and `refreshToken`. A word written with a leading `=` matches only a field of
   * exactly that name, for short words such as `=key`. Defaults to {@link DEFAULT_REDACT}.
   */
  redact?: readonly string[];
  /**
   * Also looks for secrets inside string values and the message: `Bearer` and `Basic`
   * credentials, JWT and JWE compact tokens, and the user, password, query and fragment of a
   * URL. Each is replaced with `[redacted]`. Defaults to `true`.
   */
  scrub?: boolean;
  /**
   * Further patterns for secrets inside string values and the message, such as the shape of an
   * API key this service issues. Each match is replaced with `[redacted]`. At most 16, and they
   * apply only while `scrub` is on. Write them so they cannot backtrack badly: they run on
   * text a caller may have chosen, up to about 8 KiB of each string.
   */
  scrubPatterns?: readonly RegExp[];
  /** Where records go. Defaults to one JSON line on the matching `console` method. */
  sink?: (record: LogRecord) => void;
}

export const DEFAULT_REDACT: readonly string[] = [
  'authorization',
  'cookie',
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'privatekey',
  'credential',
  'jwt',
  'session',
  'signature',
  'passphrase',
  'pwd',
  'bearer',
  'accesskey',
  '=auth',
  '=xauth',
  '=key',
  '=pass',
  '=otp',
  '=pin',
  '=sig',
  '=dsn',
];

/** The words to look for inside a name, and the names to match whole. */
interface Redaction {
  readonly contains: readonly string[];
  readonly exact: ReadonlySet<string>;
  readonly scrub: boolean;
  /** The application's own patterns, each with the `g` flag. */
  readonly patterns: readonly RegExp[];
  /** What each name seen so far was judged, bounded by {@link MAX_CACHED_NAMES}. */
  readonly names: Map<string, boolean>;
}

/**
 * Secrets that show up inside values: an authorization credential, a compact JWT or JWE, and the
 * user information, query and fragment of a URL. Each repeated part is a character class that
 * excludes whatever ends it, and a URL always matches once its scheme does, so matching stays
 * linear in the length of the text.
 *
 * A token is looked for once per run of token characters, from the first `eyJ` in the run that
 * starts a word: a later one in the same run is followed by the same text, so it fails wherever
 * the first did, and trying each would make a run of them quadratic. The lookahead finds that
 * first `eyJ` and, being a lookahead, is never retried with another.
 */
const SECRET_VALUE =
  /\b(Bearer|Basic)(\s+)([A-Za-z0-9\-._~+/]+=*)|(?<![A-Za-z0-9_-])(?=([A-Za-z0-9_-]*?)\beyJ)\4eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*){1,3}|(\bhttps?:\/\/)([^\s/?#@]*@)?([^\s?#]*)([?#]\S*)?/gi;

/** Words that follow `Bearer` or `Basic` in prose rather than as a credential. */
function looksLikeCredential(text: string): boolean {
  if (text.length < 8) return false;
  return /[0-9+/=._~-]/.test(text) || (/[a-z]/.test(text) && /[A-Z]/.test(text.slice(1)));
}

/** Replaces secrets found inside a string with `[redacted]`. */
export function scrubSecrets(text: string): string {
  if (text.length < 8) return text;
  return text.replace(
    SECRET_VALUE,
    (
      match: string,
      scheme?: string,
      space?: string,
      credential?: string,
      before?: string,
      origin?: string,
      userinfo?: string,
      rest?: string,
      query?: string,
    ) => {
      if (scheme !== undefined) {
        return looksLikeCredential(credential!) ? `${scheme}${space}[redacted]` : match;
      }
      // What came before the token in its run, such as the `id-` of `id-eyJ...`, is kept.
      if (origin === undefined) return `${before ?? ''}[redacted]`;
      if (userinfo === undefined && query === undefined) return match;
      return `${origin}${userinfo === undefined ? '' : '[redacted]@'}${rest}${query === undefined ? '' : `${query[0]}[redacted]`}`;
    },
  );
}

const normalizeName = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

const WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_DEPTH = 6;
const MAX_ITEMS = 100;
const MAX_VALUES = 2000;
const MAX_STRING = 8192;
/**
 * How far past {@link MAX_STRING} the application's patterns look, so a secret that straddles
 * the cut is still found whole before the rest is dropped.
 */
const PATTERN_SLACK = 256;
const MAX_PATTERNS = 16;
const MAX_KEYS = 200;
/** Characters of content in one record, across all strings, names and other values. */
const MAX_CHARS = 64_000;
const LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/** Flattens an error into plain data, following `cause` chains. */
export function serializeError(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error)) return error;
  const out: LogFields = { name: error.name, message: error.message };
  if (error.stack !== undefined) out.stack = error.stack;
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number') out.status = status;
  if (error.cause !== undefined && depth < MAX_DEPTH) {
    out.cause = serializeError(error.cause, depth + 1);
  }
  return out;
}

const MAX_KEY = 256;

/** Names remembered per logger. Field names repeat from record to record, so few are needed. */
const MAX_CACHED_NAMES = 1024;

function isSensitive(name: string, redact: Redaction): boolean {
  // A name longer than any real field name is judged by its start and not remembered: a name
  // can be data, and remembering it would hold on to all of it.
  const long = name.length > MAX_KEY;
  const known = long ? undefined : redact.names.get(name);
  if (known !== undefined) return known;
  const normalized = normalizeName(long ? name.slice(0, MAX_KEY) : name);
  const sensitive =
    redact.exact.has(normalized) || redact.contains.some((word) => normalized.includes(word));
  if (long) return sensitive;
  if (redact.names.size >= MAX_CACHED_NAMES) redact.names.clear();
  redact.names.set(name, sensitive);
  return sensitive;
}

/** Scrubs a string value or a message with the built-in rules and the application's patterns. */
function scrubbed(text: string, redact: Redaction): string {
  if (!redact.scrub) return text;
  let out = text;
  if (redact.patterns.length > 0) {
    // Only what can survive clipping is searched, which bounds what a slow pattern can cost.
    const reach = MAX_STRING + PATTERN_SLACK;
    let head = out.length > reach ? out.slice(0, reach) : out;
    const tail = out.length > reach ? out.slice(reach) : '';
    for (const pattern of redact.patterns) head = head.replace(pattern, '[redacted]');
    out = head + tail;
  }
  return scrubSecrets(out);
}

/** A URL without the parts that carry credentials: user, password, query and fragment. */
function safeUrl(url: URL): string {
  const copy = new URL(url.href);
  copy.username = '';
  copy.password = '';
  copy.search = '';
  copy.hash = '';
  return copy.href;
}

/**
 * Copies a value into plain JSON data. It is bounded in depth, in total size and against cycles,
 * and a value that cannot be read costs only itself, never the record.
 */
class Sanitizer {
  #redact: Redaction;
  #left = MAX_VALUES;
  #chars = MAX_CHARS;
  // The current ancestors give both the depth and the objects to check for cycles.
  #path: object[] = [];

  constructor(redact: Redaction) {
    this.#redact = redact;
  }

  #clip(value: string): string {
    const max = Math.min(MAX_STRING, Math.max(this.#chars, 0));
    this.#chars -= Math.min(value.length, max);
    return value.length > max ? `${value.slice(0, max)}[truncated]` : value;
  }

  visit(value: unknown): unknown {
    if (typeof value === 'string') return this.#clip(scrubbed(value, this.#redact));
    if (typeof value === 'function' || typeof value === 'symbol') return undefined;
    if (typeof value === 'bigint') return this.#clip(value.toString());
    if (value === null || typeof value !== 'object') {
      this.#chars -= 8;
      return value;
    }
    if (--this.#left < 0) return '[truncated]';
    if (this.#path.includes(value)) return '[circular]';
    // Entries of a Map or Set beyond what a record keeps; they are counted, not copied.
    let extra = 0;
    try {
      if (value instanceof Error) value = serializeError(value);
      else if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? '[invalid date]' : value.toISOString();
      } else if (value instanceof URL) return this.#clip(safeUrl(value));
      else if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        return `[${value.byteLength} bytes]`;
      } else if (value instanceof Set) {
        extra = Math.max(value.size - MAX_ITEMS, 0);
        value = take(value, MAX_ITEMS);
      } else if (value instanceof Map) {
        extra = Math.max(value.size - MAX_KEYS, 0);
        value = Object.fromEntries(take(value, MAX_KEYS) as [unknown, unknown][]);
      } else if (typeof Headers === 'function' && value instanceof Headers) {
        value = Object.fromEntries(value);
      }
    } catch {
      return '[unreadable]';
    }
    if (this.#path.length >= MAX_DEPTH) return '[truncated]';

    const source = value as object;
    this.#path.push(source);
    try {
      return Array.isArray(source) ? this.#array(source, extra) : this.#record(source, extra);
    } finally {
      this.#path.pop();
    }
  }

  #array(source: unknown[], extra: number): unknown[] {
    // A `[name, value]` pair, the shape of a header list entry, is redacted like a field.
    if (
      source.length === 2 &&
      typeof source[0] === 'string' &&
      isSensitive(source[0], this.#redact)
    ) {
      return [this.#clip(source[0]), '[redacted]'];
    }
    const items: unknown[] = [];
    let left = extra;
    for (let i = 0; i < source.length; i++) {
      if (i >= MAX_ITEMS || this.#chars <= 0 || this.#left <= 0) {
        left += source.length - i;
        break;
      }
      items.push(this.visit(source[i]));
    }
    if (left > 0) items.push(`[${left} more]`);
    return items;
  }

  #record(source: object, extra: number): LogFields | '[unreadable]' {
    const out: LogFields = {};
    let keys: string[];
    try {
      keys = Object.keys(source);
    } catch {
      return '[unreadable]';
    }
    // A `{ name, value }` entry, another common shape for a header, is redacted by its name.
    let named = false;
    try {
      const { name } = source as { name?: unknown };
      named = typeof name === 'string' && isSensitive(name, this.#redact);
    } catch {
      // An unreadable `name` is reported with the other fields below.
    }
    let left = extra;
    for (let i = 0; i < keys.length; i++) {
      const full = keys[i]!;
      if (i >= MAX_KEYS || this.#chars <= 0 || this.#left <= 0) {
        left += keys.length - i;
        break;
      }
      // A name is data too when the object came from parsed input.
      const key = full.length > MAX_KEY ? `${full.slice(0, MAX_KEY)}[truncated]` : full;
      this.#chars -= key.length;
      if (isSensitive(key, this.#redact) || (named && key === 'value')) {
        out[key] = '[redacted]';
        continue;
      }
      let item: unknown;
      try {
        item = (source as Record<string, unknown>)[full];
      } catch {
        out[key] = '[unreadable]';
        continue;
      }
      out[key] = this.visit(item);
    }
    if (left > 0) out['[truncated]'] = `${left} more`;
    return out;
  }
}

/** The first `count` values of an iterable, without walking the rest. */
function take<V>(source: Iterable<V>, count: number): V[] {
  const taken: V[] = [];
  for (const value of source) {
    if (taken.length >= count) break;
    taken.push(value);
  }
  return taken;
}

function consoleSink(record: LogRecord): void {
  let line: string;
  try {
    line = JSON.stringify(record);
  } catch {
    line = JSON.stringify({
      level: record.level,
      message: record.message,
      time: record.time,
      logError: 'record was not serializable',
    });
  }
  console[record.level](line);
}

/**
 * Creates a logger that writes one JSON object per record. It holds no request state: derive a
 * per-request logger with `child()` rather than mutating a shared one.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  // A level usually comes from configuration, where `INFO` is as likely as `info`.
  const level = String(options.level ?? 'info').toLowerCase() as LogLevel;
  if (!LEVELS.includes(level)) {
    throw new TypeError(`Log level must be one of ${LEVELS.join(', ')}: ${options.level}`);
  }
  const threshold = WEIGHT[level];
  const sink = options.sink ?? consoleSink;
  if (typeof sink !== 'function') throw new TypeError('Log sink must be a function');
  // A sink that sends records elsewhere is async; its rejection must not become unhandled.
  const emit = (record: LogRecord): void => {
    const result: unknown = sink(record);
    if (typeof (result as { then?: unknown } | undefined)?.then === 'function') {
      Promise.resolve(result).catch(() => {});
    }
  };
  const words = options.redact ?? DEFAULT_REDACT;
  const scrub = options.scrub ?? true;
  if (typeof scrub !== 'boolean') throw new TypeError('Log scrub must be a boolean');
  const patterns = options.scrubPatterns ?? [];
  if (!Array.isArray(patterns) || patterns.length > MAX_PATTERNS) {
    throw new TypeError(`Log scrubPatterns must be a list of at most ${MAX_PATTERNS} patterns`);
  }
  const redact: Redaction = {
    scrub,
    // Copied with the `g` flag: every match is replaced, and the caller's pattern, which may
    // be in use elsewhere, keeps its own state.
    patterns: patterns.map((pattern) => {
      if (!(pattern instanceof RegExp)) {
        throw new TypeError('Log scrubPatterns must be regular expressions');
      }
      return new RegExp(
        pattern.source,
        pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
      );
    }),
    names: new Map(),
    contains: words
      .filter((word) => !word.startsWith('='))
      .map(normalizeName)
      .filter(Boolean),
    exact: new Set(
      words
        .filter((word) => word.startsWith('='))
        .map(normalizeName)
        .filter(Boolean),
    ),
  };

  const build = (bound: LogFields): Logger => {
    // Bound fields are copied once, when the logger is made, and not again for every record.
    let fixed: LogFields;
    try {
      fixed = new Sanitizer(redact).visit(bound) as LogFields;
    } catch {
      fixed = { logError: 'bound fields could not be read' };
    }
    const write = (level: LogLevel, text: string, fields?: LogFields): void => {
      if (WEIGHT[level] < threshold) return;
      const time = new Date().toISOString();
      let message: string;
      try {
        const raw = scrubbed(String(text), redact);
        message = raw.length > MAX_STRING ? `${raw.slice(0, MAX_STRING)}[truncated]` : raw;
      } catch {
        message = '[unreadable]';
      }
      // Logging must never be the reason a request fails.
      try {
        const safe = fields ? (new Sanitizer(redact).visit(fields) as LogFields) : undefined;
        emit({ ...fixed, ...safe, level, message, time });
      } catch {
        try {
          emit({ level, message, time, logError: 'record could not be written' });
        } catch {
          // The sink itself is failing; there is nowhere left to report it.
        }
      }
    };
    return {
      debug: (message, fields) => write('debug', message, fields),
      info: (message, fields) => write('info', message, fields),
      warn: (message, fields) => write('warn', message, fields),
      error: (message, fields) => write('error', message, fields),
      child: (fields) => build({ ...bound, ...fields }),
    };
  };

  return build(options.base ?? {});
}
