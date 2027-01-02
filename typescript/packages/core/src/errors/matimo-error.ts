/**
 * Error codes and custom error class for Matimo.
 *
 * Security invariant: a MatimoError never carries credential material.
 * The constructor sanitises its message, `details` and `cause`, because
 * errors are routinely logged, serialised to JSON and shown to models.
 * Before this, `fromHttpError` stored the raw AxiosError as `cause`, and
 * an AxiosError's `config` holds the request headers (Authorization,
 * X-Api-Key…), basic-auth credentials, proxy credentials and body, so
 * `util.inspect(error)`, a structured logger or `error.cause.config`
 * leaked every credential the request used. The Python SDK mirrors this
 * in errors.py (httpx exceptions carry the request the same way).
 */

export enum ErrorCode {
  INVALID_SCHEMA = 'INVALID_SCHEMA',
  EXECUTION_FAILED = 'EXECUTION_FAILED',
  AUTH_FAILED = 'AUTH_FAILED',
  TOOL_NOT_FOUND = 'TOOL_NOT_FOUND',
  FILE_NOT_FOUND = 'FILE_NOT_FOUND',
  VALIDATION_FAILED = 'VALIDATION_FAILED',
  RATE_LIMIT_EXCEEDED = 'RATE_LIMIT_EXCEEDED',
  TIMEOUT = 'TIMEOUT',
  NETWORK_ERROR = 'NETWORK_ERROR',
  INVALID_PARAMETER = 'INVALID_PARAMETER',
  UNKNOWN_ERROR = 'UNKNOWN_ERROR',
  POLICY_DENIED = 'POLICY_DENIED',
  POLICY_TIER_BLOCKED = 'POLICY_TIER_BLOCKED',
  IDEMPOTENCY_CONFLICT = 'IDEMPOTENCY_CONFLICT',
  UNDO_NOT_AVAILABLE = 'UNDO_NOT_AVAILABLE',
}

export const ERROR_REDACTED = '[REDACTED]';

/** Deepest nesting kept when sanitising details/cause; deeper becomes '[Truncated]'. */
const MAX_DEPTH = 8;
/** Longest string kept in an error; longer is cut with a marker. */
const MAX_STRING_LENGTH = 10_000;

/**
 * Key fragments that name a secret. A key is normalised (camelCase and
 * dashes to snake_case, lower-cased) and matched by fragment, plus by
 * whole `_`-separated segment for short words (`auth`, `proxy`, `headers`)
 * that would false-positive as fragments (`author`). Mirrors
 * `_SECRET_KEY_PARTS` / `_SECRET_KEY_SEGMENTS` in errors.py.
 */
const SECRET_KEY_PARTS = [
  'password',
  'passwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'authorization',
  'credential',
  'cookie',
  'private_key',
  'access_key',
  'client_secret',
  'refresh_token',
  'session_key',
  'signing_key',
  'encryption_key',
  'api_secret',
];
const SECRET_KEY_SEGMENTS = new Set([
  'auth',
  'bearer',
  'proxy',
  'header',
  'headers',
  'username',
  'signature',
  'pwd',
  'otp',
  'session',
]);

function isSecretErrorKey(key: string): boolean {
  const normalised = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
  if (SECRET_KEY_PARTS.some((part) => normalised.includes(part))) return true;
  return normalised.split('_').some((segment) => SECRET_KEY_SEGMENTS.has(segment));
}

/**
 * Replace each BEGIN...END private-key block, in one forward pass. A single
 * lazy regex rescans to the end of the text from every unmatched header,
 * which is quadratic.
 */
function redactPemBlocks(text: string): string {
  const begin = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
  const end = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
  let out = '';
  let copied = 0;
  let header: RegExpExecArray | null;
  while ((header = begin.exec(text)) !== null) {
    end.lastIndex = begin.lastIndex;
    // No END after this header means none after any later header either.
    if (end.exec(text) === null) break;
    out += text.slice(copied, header.index) + ERROR_REDACTED;
    copied = end.lastIndex;
    begin.lastIndex = copied;
  }
  return out + text.slice(copied);
}

/**
 * Redact credential material embedded in free text: PEM private keys,
 * URL userinfo and sensitive query parameters, Bearer/Basic credentials,
 * `key=value`, `"key": "value"` and header-like (`X-Api-Key: …`) pairs,
 * JWTs and well-known API-key shapes (Stripe `sk_live_`/`sk_test_`/
 * `rk_live_`/`whsec_`, Shopify `shpat_` and siblings, OpenAI/Anthropic,
 * GitHub/GitLab, Slack, AWS, Google, npm, PyPI, SendGrid, Hugging Face).
 * Mirrors `redact_sensitive_text` in errors.py, keep the patterns in sync
 * (conformance/security/error-redaction.json runs in both suites).
 */
export function redactSensitiveText(text: string): string {
  let out = text;
  // PEM private-key blocks (and a lone header line with no END marker)
  out = redactPemBlocks(out);
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, ERROR_REDACTED);
  // scheme://user:password@host → scheme://[REDACTED]@host
  // Only the last scheme character is matched: a `[a-z][a-z0-9+.-]*` prefix makes
  // this quadratic on a long run of letters.
  out = out.replace(/([a-z0-9+.-]:\/\/)[^/@\s]+@/gi, `$1${ERROR_REDACTED}@`);
  // ?api_key=…&token=… (and #fragment equivalents)
  out = out.replace(
    /([?&#](?:access_token|refresh_token|id_token|auth_token|api[_-]?key|apikey|api[_-]?secret|access[_-]?key|private[_-]?key|session[_-]?key|client_secret|token|secret|password|passwd|auth|credential|signature|key)=)[^&#\s]*/gi,
    `$1${ERROR_REDACTED}`
  );
  // Authorization schemes. The header form is case-insensitive
  // (`Authorization: bearer …` must not slip past a capital-B check);
  // standalone `Bearer` is too, while standalone `Basic` stays
  // capitalised so ordinary prose ("basic training") is preserved.
  out = out.replace(/(authorization\s*[:=]\s*(?:Bearer|Basic)\s+)\S+/gi, `$1${ERROR_REDACTED}`);
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${ERROR_REDACTED}`);
  out = out.replace(/\b(Basic)\s+[A-Za-z0-9._~+/=-]+/g, `$1 ${ERROR_REDACTED}`);
  // "password": "…" / password=… / token: … / X-Api-Key: … /
  // X-Shopify-Access-Token: … (header-like names included)
  out = out.replace(
    /("?(?:password|passwd|pwd|client[_\s-]?secret|access[_\s-]?token|refresh[_\s-]?token|auth[_\s-]?token|bearer[_\s-]?token|api[_\s-]?key|api[_\s-]?secret|access[_\s-]?key|private[_\s-]?key|session[_\s-]?key|signing[_\s-]?key|encryption[_\s-]?key|app[_\s-]?secret|shared[_\s-]?secret|webhook[_\s-]?secret|secret|token|authorization|credential|set[_\s-]?cookie|cookie)"?\s*[:=]\s*)(?!(?:Bearer|Basic)\s|\[REDACTED\])("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    `$1${ERROR_REDACTED}`
  );
  // JWTs
  out = out.replace(
    /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    ERROR_REDACTED
  );
  // Well-known API-key shapes: Stripe secret/restricted/webhook
  // (sk_live_/sk_test_/rk_live_/whsec_), Shopify (shpat_/shpca_/shppa_/
  // shpss_), OpenAI/Anthropic, GitHub/GitLab, Slack, AWS access key ids,
  // Google API/OAuth, npm, PyPI, SendGrid, Hugging Face. The lookbehind
  // keeps identifiers that merely contain a shape as a substring
  // (`task_live_…`) intact, while a key after `=`, `(`, `/`, quotes etc.
  // is still caught. Publishable keys (pk_live_…) are public by design
  // and deliberately not redacted.
  out = out.replace(
    /(?<![A-Za-z0-9])(?:(?:sk|rk)[_-](?:live|test|proj)[_-][A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|shp(?:at|ca|pa|ss)_[A-Za-z0-9]{8,}|sk-ant-(?:api03-)?[A-Za-z0-9_-]{8,}|sk-(?:live|test|proj)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{10,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,})/g,
    ERROR_REDACTED
  );
  if (out.length > MAX_STRING_LENGTH) {
    out = out.slice(0, MAX_STRING_LENGTH) + '…[truncated]';
  }
  return out;
}

/**
 * Deep-copy `value` with secret-named keys and credential-shaped strings
 * redacted. Cycles, excessive depth, binary data, functions and objects
 * whose accessors throw are replaced with markers rather than propagated,
 * so sanitising an adversarial error object can neither leak nor crash.
 * Mirrors `sanitize_error_value` in errors.py.
 */
export function sanitizeErrorValue(value: unknown): unknown {
  return sanitizeValue(value, 0, new WeakSet());
}

function sanitizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (value === null || value === undefined) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return '[Function]';
  if (depth >= MAX_DEPTH) return '[Truncated]';
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return '[Binary]';
  if (value instanceof Error) {
    return { name: redactSensitiveText(value.name), message: redactSensitiveText(value.message) };
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => sanitizeValue(item, depth + 1, seen));
      }
      if (value instanceof Map) {
        return Array.from(value.entries()).map(([k, v]) => [
          // Keys are redacted too: a credential used as a key must not leak.
          typeof k === 'string' ? redactSensitiveText(k) : sanitizeValue(k, depth + 1, seen),
          typeof k === 'string' && isSecretErrorKey(k)
            ? ERROR_REDACTED
            : sanitizeValue(v, depth + 1, seen),
        ]);
      }
      if (value instanceof Set) {
        return Array.from(value.values()).map((item) => sanitizeValue(item, depth + 1, seen));
      }
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) {
        // Class instances (AxiosError config, http agents, request objects…)
        // are never copied field-by-field: only the type name survives.
        const ctor = (value as { constructor?: { name?: string } }).constructor;
        return { type: ctor?.name ?? 'Object' };
      }
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [
          // Keys are redacted too: a credential used as a key must not leak.
          redactSensitiveText(k),
          isSecretErrorKey(k) ? ERROR_REDACTED : sanitizeValue(v, depth + 1, seen),
        ])
      );
    } catch {
      // Throwing getter / hostile Proxy: fail closed.
      return '[Unserializable]';
    } finally {
      seen.delete(value);
    }
  }
  return '[Unserializable]';
}

/** Scalar error properties that are safe and useful to keep on a sanitised cause. */
const SAFE_CAUSE_PROPS = ['code', 'status', 'statusCode', 'retryable'] as const;

/**
 * Replace an arbitrary thrown value with a log-safe equivalent.
 *
 * An `Error` cause (e.g. an AxiosError) becomes a plain `Error` carrying
 * only its redacted name/message plus allowlisted scalar properties
 * (`code`, `status`, `statusCode`, `retryable`) and a recursively
 * sanitised nested cause. `config`, `request`, `response`, headers and
 * stack are dropped. Non-Error causes are deep-sanitised copies.
 * Mirrors `sanitize_error_cause` in errors.py.
 */
export function sanitizeErrorCause(cause: unknown): unknown {
  return sanitizeCause(cause, 0);
}

function sanitizeCause(cause: unknown, depth: number): unknown {
  if (cause === undefined || cause === null) return cause;
  if (cause instanceof Error) {
    const clean = new Error(redactSensitiveText(cause.message)) as Error & Record<string, unknown>;
    clean.name = redactSensitiveText(cause.name);
    delete clean.stack;
    const source = cause as unknown as Record<string, unknown>;
    for (const prop of SAFE_CAUSE_PROPS) {
      const v = source[prop];
      if (typeof v === 'string') clean[prop] = redactSensitiveText(v);
      else if (typeof v === 'number' || typeof v === 'boolean') clean[prop] = v;
    }
    if (cause instanceof MatimoError && cause.details !== undefined) {
      clean.details = sanitizeErrorValue(cause.details);
    }
    if (depth < MAX_DEPTH && source.cause !== undefined) {
      clean.cause = sanitizeCause(source.cause, depth + 1);
    }
    return clean;
  }
  return sanitizeErrorValue(cause);
}

/**
 * Custom error class for Matimo.
 *
 * `message`, `details` and `cause` are sanitised in the constructor (see
 * the module note): `error.cause` is therefore never the original thrown
 * object, and `details` is a redacted copy, not the object passed in.
 */
export class MatimoError extends Error {
  public cause?: Error | unknown;
  public details?: Record<string, unknown>;

  constructor(
    message: string,
    public code: ErrorCode,
    details?: Record<string, unknown>,
    cause?: Error | unknown
  ) {
    super(redactSensitiveText(message));
    this.name = 'MatimoError';
    this.details =
      details === undefined ? undefined : (sanitizeErrorValue(details) as Record<string, unknown>);
    this.cause = sanitizeErrorCause(cause);
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      details: this.details,
      cause:
        this.cause instanceof Error
          ? {
              message: this.cause.message,
              name: this.cause.name,
              ...((this.cause as { code?: unknown }).code !== undefined
                ? { code: (this.cause as { code?: unknown }).code }
                : {}),
            }
          : this.cause,
    };
  }
}

/**
 * Normalize an HTTP/Axios-style error into a MatimoError preserving useful metadata.
 * This avoids importing axios in the errors module and works with any object
 * that follows the common `error.response` shape.
 *
 * Maps HTTP status codes and network-level failure modes to specific
 * `ErrorCode`s (rather than always collapsing to `EXECUTION_FAILED`) so
 * callers, including the MCP boundary, can tell a model whether a
 * failure is worth retrying (`details.retryable`) and roughly why.
 *
 * The raw error is never retained: the constructor sanitises the cause
 * (dropping Axios `config`/`request`/`response`, which carry headers and
 * credentials) and the response body in `details` is redacted the same way.
 */
export function fromHttpError(error: unknown, message = 'HTTP request failed'): MatimoError {
  const asAny = error as Record<string, unknown> | undefined;
  const response = asAny?.response as Record<string, unknown> | undefined;

  if (response !== undefined) {
    const statusCode = (response.status as number | undefined) ?? 500;
    const details = response.data as Record<string, unknown> | undefined;
    const meta: Record<string, unknown> = { statusCode };
    if (details !== undefined) meta.details = details;
    meta.originalError = asAny?.message ?? String(error ?? '');
    meta.retryable = statusCode === 429 || statusCode >= 500;

    let code: ErrorCode;
    if (statusCode === 401 || statusCode === 403) {
      code = ErrorCode.AUTH_FAILED;
    } else if (statusCode === 429) {
      code = ErrorCode.RATE_LIMIT_EXCEEDED;
    } else {
      code = ErrorCode.EXECUTION_FAILED;
    }

    return new MatimoError(message, code, meta, error);
  }

  // No response, a network-level failure (timeout, DNS, connection refused)
  // or a non-HTTP error entirely. There is no real HTTP status here, so
  // `statusCode` is intentionally omitted rather than faked as 500.
  const nodeErrorCode = asAny?.code as string | undefined;
  const isAxiosError = asAny?.isAxiosError === true;
  const meta: Record<string, unknown> = {
    originalError: asAny?.message ?? String(error ?? ''),
  };

  let code: ErrorCode;
  if (nodeErrorCode === 'ECONNABORTED' || nodeErrorCode === 'ETIMEDOUT') {
    code = ErrorCode.TIMEOUT;
    meta.retryable = true;
  } else if (isAxiosError || nodeErrorCode !== undefined) {
    code = ErrorCode.NETWORK_ERROR;
    meta.retryable = true;
  } else {
    code = ErrorCode.UNKNOWN_ERROR;
    meta.retryable = false;
  }

  return new MatimoError(message, code, meta, error);
}

/** Create a validation error with context. */
export function createValidationError(
  message: string,
  details?: Record<string, unknown>
): MatimoError {
  return new MatimoError(message, ErrorCode.VALIDATION_FAILED, details);
}

/** Create an execution error with context. */
export function createExecutionError(
  message: string,
  details?: Record<string, unknown>
): MatimoError {
  return new MatimoError(message, ErrorCode.EXECUTION_FAILED, details);
}
