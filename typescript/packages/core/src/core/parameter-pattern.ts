import { MatimoError, ErrorCode } from '../errors/matimo-error.js';
import type { Parameter } from './types.js';

/**
 * Parameter `pattern` validation and HTTP `allowed_hosts` enforcement.
 * Mirrors: python/packages/core/src/matimo/core/parameter_pattern.py
 *
 * A tool parameter may declare `pattern:` (a regular expression). When it
 * does, the supplied value must be a string matching the whole pattern
 * before policy/approval/execution. Provider tools use it to pin
 * agent-supplied host parts to a single DNS label / provider domain so
 * URL injection characters can never move the request, and its
 * credential header, to an attacker-chosen host.
 *
 * Independently, an HTTP execution may declare `allowed_hosts:` (exact
 * hostnames, or `*.example.com` for any subdomain of example.com, at any
 * depth, but not example.com itself). The HTTP executor checks the
 * fully-resolved URL against it before any header is templated or sent.
 */

interface PatternTool {
  name: string;
  parameters?: Record<string, Parameter>;
}

/** Throw INVALID_PARAMETER if any patterned parameter value violates its pattern. */
export function validateParameterPatterns(
  tool: PatternTool,
  params: Record<string, unknown>
): void {
  for (const [name, def] of Object.entries(tool.parameters ?? {})) {
    if (!def.pattern) continue;
    const value = params[name];
    if (value === undefined || value === null) continue;
    let regex: RegExp;
    try {
      regex = new RegExp(`^(?:${def.pattern})$`);
    } catch {
      throw new MatimoError(
        `Tool '${tool.name}' parameter '${name}' declares an invalid pattern`,
        ErrorCode.INVALID_SCHEMA,
        { toolName: tool.name, parameter: name }
      );
    }
    if (typeof value !== 'string' || !regex.test(value)) {
      throw new MatimoError(
        `Parameter '${name}' for tool '${tool.name}' does not match the required pattern`,
        ErrorCode.INVALID_PARAMETER,
        { toolName: tool.name, parameter: name }
      );
    }
  }
}

/** True when `hostname` matches an exact or `*.suffix` allowlist entry. */
export function hostMatchesAllowlist(hostname: string, allowedHosts: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return allowedHosts.some((entry) => {
    const allowed = entry.toLowerCase().replace(/\.$/, '');
    if (allowed.startsWith('*.')) {
      const suffix = allowed.slice(2);
      return host.length > suffix.length + 1 && host.endsWith(`.${suffix}`);
    }
    return host === allowed;
  });
}

/**
 * Throw POLICY_DENIED unless `url` parses, uses https, carries no
 * userinfo, and its hostname matches `allowedHosts`. No-op when the
 * tool declares no allowlist.
 */
export function assertAllowedHost(
  toolName: string,
  url: string,
  allowedHosts: string[] | undefined
): void {
  if (!allowedHosts || allowedHosts.length === 0) return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new MatimoError(
      `Execution blocked: tool '${toolName}' produced an unparseable URL`,
      ErrorCode.POLICY_DENIED,
      { toolName }
    );
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    !hostMatchesAllowlist(parsed.hostname, allowedHosts)
  ) {
    throw new MatimoError(
      `Execution blocked: tool '${toolName}' may only call ${allowedHosts.join(', ')}; ` +
        `refusing host '${parsed.hostname}'`,
      ErrorCode.POLICY_DENIED,
      { toolName, hostname: parsed.hostname, allowedHosts }
    );
  }
}
