/**
 * MCP HTTP transport hardening + HITL misconfiguration checks.
 *
 * Mirrors: python/packages/core/src/matimo/mcp/http_hardening.py
 * Shared decisions: conformance/mcp/http-hardening.json
 *
 * Rules (identical in both SDKs):
 * - No wildcard CORS, ever. `allowedOrigins` defaults to empty: browser
 *   requests (which always carry an `Origin` header) are refused with 403
 *   until the operator lists the exact origins allowed. Non-browser clients
 *   send no `Origin` and are unaffected (the bearer token still applies).
 *   This is the MCP spec's DNS-rebinding defence: a malicious web page in the
 *   operator's browser must not be able to drive a loopback MCP server.
 * - An origin matches only exactly: scheme + host + port (scheme/host
 *   case-insensitive, one trailing slash ignored). Subdomains, suffix tricks
 *   (`app.example.com.evil.com`), paths and userinfo never match.
 * - Request bodies are capped (default 1 MiB) so a client cannot exhaust
 *   memory with an unbounded POST.
 * - `enableHITL: true` with no `onHITL` handler is a startup error, not a
 *   silent deny: quarantined calls would otherwise be rejected without a
 *   human ever being asked, and MCP elicitation does not decide HITL
 *   quarantine.
 */
import { MatimoError, ErrorCode } from '../errors/matimo-error.js';

export const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB

const ORIGIN_RE = /^(https?):\/\/([^/\s@?#]+)$/i;

/** Canonical `scheme://host[:port]` form, or null if not a valid origin. */
export function normalizeOrigin(origin: string): string | null {
  let candidate = origin.trim();
  if (candidate.endsWith('/')) candidate = candidate.slice(0, -1);
  const match = ORIGIN_RE.exec(candidate);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  const authority = match[2].toLowerCase();
  if (authority.includes('*')) return null;
  return `${scheme}://${authority}`;
}

/** Normalise the operator allowlist; refuse wildcards and malformed entries. */
export function validateAllowedOrigins(allowedOrigins: string[] | undefined): string[] {
  const normalized: string[] = [];
  for (const entry of allowedOrigins ?? []) {
    if (typeof entry !== 'string' || entry.trim() === '*') {
      throw new MatimoError(
        "MCP server: wildcard allowedOrigins ('*') is not permitted — " +
          'list each exact browser origin allowed to call this server, ' +
          "e.g. allowedOrigins: ['https://app.example.com']. " +
          'Non-browser clients need no entry.',
        ErrorCode.INVALID_PARAMETER
      );
    }
    const origin = normalizeOrigin(entry);
    if (origin === null) {
      throw new MatimoError(
        `MCP server: invalid allowedOrigins entry '${entry}' — expected an ` +
          "exact origin like 'https://app.example.com' or 'http://localhost:5173' " +
          '(scheme + host + optional port, no path).',
        ErrorCode.INVALID_PARAMETER
      );
    }
    if (!normalized.includes(origin)) normalized.push(origin);
  }
  return normalized;
}

/** Resolve the body cap; refuse non-positive or non-integer values. */
export function validateMaxBodyBytes(maxBodyBytes: number | undefined): number {
  if (maxBodyBytes === undefined) return DEFAULT_MAX_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new MatimoError(
      `MCP server: maxBodyBytes must be a positive integer, got ${maxBodyBytes}.`,
      ErrorCode.INVALID_PARAMETER
    );
  }
  return maxBodyBytes;
}

/** No Origin header (non-browser client) is allowed; otherwise exact match only. */
export function originAllowed(
  origin: string | string[] | undefined,
  allowedOrigins: string[]
): boolean {
  // A duplicated Origin header is never legitimate from a browser.
  if (Array.isArray(origin)) return false;
  if (origin === undefined || origin.trim() === '') return true;
  const normalized = normalizeOrigin(origin);
  return normalized !== null && allowedOrigins.includes(normalized);
}

/** The Access-Control-Allow-Origin value to echo, or null to send no CORS grant. */
export function corsOrigin(
  origin: string | string[] | undefined,
  allowedOrigins: string[]
): string | null {
  if (Array.isArray(origin) || origin === undefined || origin.trim() === '') return null;
  const normalized = normalizeOrigin(origin);
  return normalized !== null && allowedOrigins.includes(normalized) ? normalized : null;
}

/** Fail loud at startup when HITL quarantine has nobody to ask (B6). */
export function assertHitlHandler(enableHitl: boolean, hasHandler: boolean): void {
  if (enableHitl && !hasHandler) {
    throw new MatimoError(
      'MCP server: policy enableHITL is true but no onHITL handler is set — ' +
        'quarantined calls would be denied without a human ever being asked ' +
        '(MCP elicitation decides per-call approval, not HITL quarantine). ' +
        'Pass onHITL in MCPServerOptions, or set enableHITL: false.',
      ErrorCode.INVALID_PARAMETER
    );
  }
}
