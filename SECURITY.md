# Security — Matimo

How to report a vulnerability, what Matimo's governance layer protects against today, what it does not, and the rules contributors follow. Applies to `@matimo/*` 0.3.x (TypeScript) and `matimo` 0.2.x (Python).

## Table of Contents

- [Reporting Security Issues](#reporting-security-issues)
- [What Matimo Enforces](#what-matimo-enforces)
- [Known Limitations](#known-limitations)
- [Deployment Checklist](#deployment-checklist)
- [Rules for Contributors](#rules-for-contributors)
- [Third-Party Credentials — Always BYOK](#third-party-credentials--always-byok)

---

## Reporting Security Issues

**Do not** open a public GitHub issue for a vulnerability.

1. **Report privately** through a [GitHub security advisory](https://github.com/tallclub/matimo/security/advisories/new) or by email to security@matimo.dev.
2. **Include** the type of vulnerability, steps to reproduce, affected package and version, potential impact, and a suggested fix if you have one.
3. **Response timeline:** acknowledgment within 48 hours, an initial fix within 7 days, a release within 14 days.

Security fixes ship as patch releases of the affected SDK and are noted in the [CHANGELOG](./CHANGELOG.md) and GitHub releases.

---

## What Matimo Enforces

Every tool call — built-in, provider package, or agent-created — goes through `execute()`, which applies these checks in both SDKs. Details: [POLICY_AND_LIFECYCLE.md](./docs/api-reference/POLICY_AND_LIFECYCLE.md).

| Control | What it does |
|---------|--------------|
| **Risk classification** | Every tool is `low`, `medium`, `high` or `critical`, from its method, execution type and declared `risk` |
| **Content rules** | Nine deterministic rules check agent-created and untrusted tools: no function or command execution, no SSRF targets, no unauthorized credential placeholders, no reserved `matimo_` namespace, forced approval, blocked HTTP methods, blocked domains, forced draft status |
| **SSRF check at execution** | The fully resolved URL is checked against private, loopback, link-local, carrier-grade NAT, IPv4-mapped and unique-local IPv6 and metadata addresses before the request is sent. The connection is refused if the hostname resolves to one (`MATIMO_ALLOW_PRIVATE_DNS=true` opts out), and every redirect hop is re-checked |
| **Approval** | Medium-risk-or-above tools (HTTP `POST`/`PUT`/`PATCH`/`DELETE` writes, `type: command`, function tools declaring `risk: medium` or higher), `requires_approval: true` tools, and SQL with destructive keywords ask the instance's `onApproval` / `on_approval` callback before running, unless the tool's YAML opts out with `requires_approval: false` or `governanceMode: 'legacy'` is set. With no callback, the call is rejected. Per-call waivers (`approved: true` / `approved=True`, per-call `onApproval` / `on_approval`) are ignored in secure mode and in production — only explicit `legacy` governance outside production honours them — and a named approver who is the requester is refused as self-approval |
| **HITL quarantine** | Tools at or above `hitlMinRiskLevel` can be held for a human decision (`onHITL`) |
| **Draft gate** | Draft tools never run in an environment containing `prod`, and elsewhere only for an `admin` caller; `matimo_approve_tool` requires `admin` and refuses the tool's creator |
| **Approval manifest** | Approvals are HMAC-signed with `MATIMO_APPROVAL_SECRET` and verified in constant time; an edited tool file loses its approval — reload rejects it and `execute()` refuses it until `matimo_approve_tool` re-approves the current definition. In production (`NODE_ENV`/`MATIMO_ENV` containing `prod`) or with `MATIMO_APPROVAL_SECRET_STRICT=true`, a missing, weak, default or short (<32 chars) secret is rejected at startup instead of signing with a guessable key |
| **Error redaction** | `MatimoError` sanitises its message, details and cause in both SDKs, so a failed HTTP call cannot leak request headers, basic-auth/proxy credentials or API keys into logs, JSON or a model's context. The raw Axios/httpx exception is never retained |
| **Credentials outside parameters** | Secrets come from `credentials` or the environment and are filled into credential placeholders at call time; they never reach the model, approval callbacks or events |
| **Audit trail** | Every call emits events; `JsonlFileSink` writes a hash-chained log with secret-looking fields redacted, `verifyAuditLog` finds the first altered line, and a chain-head anchor (sidecar `<log>.anchor.json` by default, optionally HMAC-signed via `MATIMO_AUDIT_ANCHOR_SECRET` or kept in external append-only storage) makes tail truncation detectable |
| **MCP** | HTTP servers require a bearer token (`MATIMO_MCP_TOKEN`, or a generated one) compared in constant time, and bind `127.0.0.1` unless you set `--host`; approvals are asked of the client's user through elicitation, and the model cannot approve its own call; browser `Origin`s are refused unless exactly allowlisted (no wildcard CORS) and request bodies are capped (1 MiB default) |
| **File roots** | With `MATIMO_FILE_ROOTS` set, the file tools refuse any path outside the listed directories, symlinks resolved. Off by default |
| **Embedded code** | Inline `code` in YAML is off unless `MATIMO_ALLOW_EMBEDDED_CODE=true` (TypeScript) |
| **Response size** | Large responses are truncated before they reach the model |

---

## Known Limitations

Plan around these; they are tracked on the [roadmap](./docs/ROADMAP.md).

- **Parameter validation is schema-shaped, not semantic.** Parameters are checked against the YAML types, `enum` and `required` before approval and execution, but a well-typed value can still be the wrong value. Validate meaning in your app or in function-tool code.
- **Function tools run in-process.** `type: function` code runs with the host's permissions; the static code check is not a sandbox. Load function tools only from sources you trust, and keep agent-written tools in `untrustedPaths`.
- **Command tools inherit the environment.** A `type: command` tool sees the process environment (plus per-call credentials). Every call asks for approval, but run them only where that environment holds nothing the command shouldn't read.
- **SSRF is best effort in Python.** TypeScript pins the connection to the address it checked. Python checks resolution before each request and redirect hop, so a resolver that changes its answer between the check and the connect can still win a narrow race. Route outbound traffic through an egress proxy for a hard guarantee.
- **File tools are unconfined unless you set `MATIMO_FILE_ROOTS`.** `read`, `write`, `edit`, `search`, `find_files` and `notebook_edit` otherwise reach anything the process can. Approval is the only other control.
- **SQL approval is keyword based.** Statements and functions that touch files, the OS or other servers are listed, but a keyword list cannot be complete. Give the database role only the privileges the agent needs.
- **`execute` and `execute_start` have no shell by default, and are not a sandbox.** They run any program the process can, with its environment. File roots do not limit what a running program touches. On Windows, `.bat` and `.cmd` files are refused without a shell.
- **Composio and Bruno write tools** don't declare `requires_approval`; in secure mode their medium-or-above risk still gates them per call. `requires_approval: false` or `governanceMode: 'legacy'` removes that gate.
- **MCP over plain HTTP.** The server now binds loopback and requires a token, but the token and tool traffic are readable on the network if you bind a wider address without HTTPS. Use `--https` or terminate TLS in front of it. Browser `Origin` values are allowlisted exactly (never wildcard) and request bodies are capped; keep the token secret.

---

## Deployment Checklist

- [ ] Secrets come from the environment, a secret manager, or per-call `credentials` — never from YAML, code or tool parameters
- [ ] `MATIMO_APPROVAL_SECRET` is set to a stable random value of at least 32 characters (enforced in production; `MATIMO_APPROVAL_SECRET_STRICT=true` enforces it everywhere)
- [ ] An `onApproval` / `on_approval` callback reaches a human who is not the requesting agent (return `ApprovalDecision` with the approver identity); `MATIMO_AUTO_APPROVE` is not set
- [ ] Agent-created tool directories are listed in `untrustedPaths`
- [ ] The policy's `environment` names production as such (it contains `prod`)
- [ ] MCP over HTTP uses a bearer token and HTTPS; browser origins are allowlisted exactly (`--allowed-origins`), never wildcard
- [ ] An `auditSink` is configured and the log is kept where agents can't write
- [ ] `MATIMO_FILE_ROOTS` lists the only directories the file tools may reach
- [ ] `MATIMO_POSTGRES_SSL` is `verify-full` for any database that is not on the same host
- [ ] Dependencies audited (`pnpm audit`, `pip-audit`)

---

## Rules for Contributors

### 1. Validate Untrusted Input

Function-tool code receives parameters as the model wrote them. Check types and ranges before use, and throw `MatimoError` with `ErrorCode.INVALID_PARAMETER`.

```typescript
if (typeof params.limit !== 'number' || params.limit < 1 || params.limit > 100) {
  throw new MatimoError('limit must be 1-100', ErrorCode.INVALID_PARAMETER);
}
```

### 2. Never Hardcode Secrets

A tool's YAML names its credential as a placeholder; Matimo fills it at call time from the call's `credentials`, then `MATIMO_<NAME>`, then `<NAME>` in the environment.

```yaml
# ❌ WRONG: hardcoded secret
headers:
  Authorization: 'Bearer ghp_xxxxxxxxxxxxxxxxxxxx'

# ✅ CORRECT: credential placeholder
headers:
  Authorization: 'Bearer {GITHUB_TOKEN}'
notes:
  env: GITHUB_TOKEN
```

A placeholder is treated as a credential only when its name contains `TOKEN`, `KEY`, `SECRET`, `PASSWORD`, `CREDENTIAL`, `AUTH`, `BEARER` or `API_KEY`. For basic auth, use `authentication.username_env` / `password_env`. See [AUTHENTICATION.md](./docs/user-guide/AUTHENTICATION.md).

### 3. Never Log Secrets

Use the Matimo logger, log tool names and outcomes, and never log tokens, credentials, or raw parameters that may contain them.

### 4. Safe Errors

Throw `MatimoError` with an `ErrorCode` and a message that helps the caller without exposing internals, stack traces or secrets. See [ERRORS.md](./docs/api-reference/ERRORS.md).

### 5. Shell Commands

Prefer `type: http` or `type: function` over `type: command`. If a command tool is necessary, pass parameters as separate `args` entries rather than interpolating them into one shell string, and never pass a secret as a command-line argument (it is visible in the process list).

### 6. Risk and Approval

Every tool needs a risk classification. HTTP `DELETE` tools must declare `requires_approval: true` and function tools must declare `risk:`; `pnpm validate-tools` enforces both.

---

## Third-Party Credentials — Always BYOK

Credentials always come from the deploying application — its environment or per-call `credentials` — never from a value baked into a tool definition or shipped in a Matimo package. This is also how Matimo keeps every provider connector on a bring-your-own-key model, so the compliance relationship with that provider (its Terms of Service, usage policy, data handling) stays directly between the end user and the provider, not routed through any Matimo-operated account or infrastructure.

`@matimo/composio` is the clearest example: every `composio_*` tool requires a caller-supplied `COMPOSIO_API_KEY` plus a `composio_connected_account_id` obtained through Composio's own OAuth flow — see [`docs/COMPOSIO.md`](./docs/COMPOSIO.md) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md). Before adding a new third-party connector, see [CONTRIBUTING.md § Third-Party Connectors — Credential Policy](./CONTRIBUTING.md#third-party-connectors--credential-policy-byok).

---

## Resources

- [OWASP Top 10 for LLM Applications](https://owasp.org/www-project-top-10-for-large-language-model-applications/)
- [OWASP Top 10](https://owasp.org/www-project-top-ten/)
- Questions about security that aren't vulnerabilities: [GitHub Discussions](https://github.com/tallclub/matimo/discussions)
