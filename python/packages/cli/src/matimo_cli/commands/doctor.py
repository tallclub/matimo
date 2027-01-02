"""
``matimo doctor`` — diagnose a Matimo project, not just the runtime.

``matimo doctor [--root <dir>] [--policy <path>] [--tools <dir>]...
                [--audit-log <path>] [--strict] [--json]``

Checks, in both SDKs at parity (mirrors packages/cli/src/commands/doctor.ts):
  runtime   Python version, installed Matimo packages
  config    policy.yaml discovery, unknown keys, and policy gaps
            (legacy governance, command/function tools allowed, wildcard
            domains/credentials, DELETE allowed, HITL threshold too high…)
  tools     every project tool definition: schema, duplicate names,
            missing risk, missing credential env vars, and approval gaps
            (medium+ writes that would run unasked)
  reviewer  whether a human reviewer is actually wired: on_approval/on_hitl
            in source, MATIMO_AUTO_APPROVE / MATIMO_APPROVED_PATTERNS
            bypasses, MATIMO_APPROVAL_SECRET
  audit     audit log chain verification and chain-head anchor presence
            (an unanchored log can be tail-truncated undetectably)

Exit code 1 when any check errors, or (with --strict) warns. --json emits
the structured report for CI.
"""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

DoctorSeverity = Literal["pass", "info", "warn", "error"]
DoctorCategory = Literal["runtime", "config", "tools", "reviewer", "audit"]

DOCTOR_HELP = """matimo doctor — diagnose your Matimo setup

Usage: matimo doctor [options]

Options:
  --root <dir>        Project directory to inspect (default: current directory)
  --policy <path>     Policy YAML file (default: <root>/policy.yaml if present)
  --tools <dir>       Directory holding tool definitions (repeatable;
                      default: <root>/tools and <root>/matimo-tools if present)
  --audit-log <path>  Audit JSONL log to verify (default: common locations)
  --strict            Exit 1 on warnings as well as errors (for CI)
  --json              Print the structured report as JSON
  -h, --help          Show this help

Checks config/policy gaps, tool definitions, reviewer wiring
(on_approval/on_hitl, auto-approve bypasses) and the audit log + anchor."""

_RISK_RANK = {"low": 0, "medium": 1, "high": 2, "critical": 3}
_SKIP_DIRS = {
    "node_modules",
    ".git",
    "dist",
    "build",
    ".venv",
    "__pycache__",
    "coverage",
}
_AUTH_PATTERNS = ("TOKEN", "SECRET", "KEY", "PASSWORD", "CREDENTIAL", "AUTH")
_PLACEHOLDER_RE = re.compile(r"\{(\w+)\}")

_KNOWN_POLICY_KEYS = {
    "allowedDomains",
    "allowed_domains",
    "allowedCredentials",
    "allowed_credentials",
    "allowedHttpMethods",
    "allowed_http_methods",
    "allowCommandTools",
    "allow_command_tools",
    "allowFunctionTools",
    "allow_function_tools",
    "protectedNamespaces",
    "protected_namespaces",
    "enableHITL",
    "enable_hitl",
    "quarantineRiskLevels",
    "quarantine_risk_levels",
    "hitlMinRiskLevel",
    "hitl_min_risk_level",
    "approvalTtlSeconds",
    "approval_ttl_seconds",
    "governanceMode",
    "governance_mode",
}


@dataclass
class DoctorCheck:
    id: str
    category: DoctorCategory
    severity: DoctorSeverity
    message: str
    hint: str | None = None

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "id": self.id,
            "category": self.category,
            "severity": self.severity,
            "message": self.message,
        }
        if self.hint:
            data["hint"] = self.hint
        return data


@dataclass
class DoctorOptions:
    root: str | None = None
    policy_path: str | None = None
    tool_paths: list[str] | None = None
    audit_log_path: str | None = None
    strict: bool = False
    json: bool = False
    env: dict[str, str] | None = None
    help: bool = False


@dataclass
class DoctorReport:
    ok: bool
    strict: bool
    root: str
    errors: int
    warnings: int
    checks: list[DoctorCheck] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "strict": self.strict,
            "root": self.root,
            "errors": self.errors,
            "warnings": self.warnings,
            "checks": [c.to_dict() for c in self.checks],
        }


def parse_doctor_args(args: list[str]) -> DoctorOptions:
    options = DoctorOptions(tool_paths=[])
    value_flags = {
        "--root": "root",
        "--policy": "policy_path",
        "--audit-log": "audit_log_path",
    }
    i = 0
    while i < len(args):
        arg = args[i]
        if arg == "--json":
            options.json = True
        elif arg == "--strict":
            options.strict = True
        elif arg in ("--help", "-h"):
            options.help = True
        elif arg == "--tools" or arg in value_flags:
            i += 1
            if i >= len(args):
                raise ValueError(f"matimo doctor: {arg} needs a value\n\n{DOCTOR_HELP}")
            if arg == "--tools":
                assert options.tool_paths is not None
                options.tool_paths.append(args[i])
            else:
                setattr(options, value_flags[arg], args[i])
        else:
            raise ValueError(f"matimo doctor: unknown option {arg}\n\n{DOCTOR_HELP}")
        i += 1
    if not options.tool_paths:
        options.tool_paths = None
    return options


def _walk_files(root: Path, max_depth: int, accept: Any) -> list[Path]:  # noqa: ANN401
    found: list[Path] = []

    def visit(directory: Path, depth: int) -> None:
        try:
            entries = sorted(directory.iterdir(), key=lambda p: p.name)
        except OSError:
            return
        for entry in entries:
            if entry.is_dir():
                if (
                    depth < max_depth
                    and entry.name not in _SKIP_DIRS
                    and not entry.name.startswith(".")
                ):
                    visit(entry, depth + 1)
            elif entry.is_file() and accept(entry):
                found.append(entry)

    visit(root, 0)
    return sorted(found)


def _is_auth_var(name: str) -> bool:
    upper = name.upper()
    return any(p in upper for p in _AUTH_PATTERNS)


def _glob_matches(pattern: str, value: str) -> bool:
    regex = "^" + ".*".join(re.escape(p) for p in pattern.split("*")) + "$"
    return re.match(regex, value) is not None


@dataclass
class _PolicyView:
    governance_mode: str = "secure"
    enable_hitl: bool = False
    hitl_threshold: str = "medium"
    allowed_domains: list[str] | None = None
    allowed_credentials: list[str] | None = None
    allowed_http_methods: list[str] = field(default_factory=lambda: ["GET", "POST"])
    allow_command_tools: bool = False
    allow_function_tools: bool = False


def run_doctor(options: DoctorOptions | None = None) -> DoctorReport:
    options = options or DoctorOptions()
    root = Path(options.root or Path.cwd()).resolve()
    env: dict[str, str] = options.env if options.env is not None else dict(os.environ)
    checks: list[DoctorCheck] = []

    def add(
        category: DoctorCategory,
        check_id: str,
        severity: DoctorSeverity,
        message: str,
        hint: str | None = None,
    ) -> None:
        checks.append(
            DoctorCheck(
                check_id,
                category,
                severity,
                message,
                hint if severity != "pass" else None,
            )
        )

    def resolve_from_root(p: str) -> Path:
        path = Path(p)
        return path if path.is_absolute() else (root / path).resolve()

    try:
        from matimo import (  # noqa: PLC0415
            ToolDefinition,
            classify_execution_risk,
            definition_requires_approval,
            load_policy_from_file,
            verify_audit_log,
        )

        core: Any = True
    except Exception:  # noqa: BLE001 - doctor reports it instead of crashing
        core = None
    try:
        import yaml  # noqa: PLC0415
    except Exception:  # noqa: BLE001
        yaml = None  # type: ignore[assignment]

    # ─── runtime ─────────────────────────────────────────────────────────
    v = sys.version_info
    add(
        "runtime",
        "runtime.python",
        "pass" if v >= (3, 11) else "error",
        f"Python {v.major}.{v.minor}.{v.micro}"
        + ("" if v >= (3, 11) else " (3.11+ required)"),
        "Upgrade: https://python.org",
    )
    if not core:
        add(
            "runtime",
            "runtime.core",
            "error",
            "matimo core could not be imported",
            "Install it: pip install matimo",
        )
    else:
        try:
            import importlib.metadata as md  # noqa: PLC0415

            add(
                "runtime",
                "runtime.core",
                "pass",
                f"matimo v{md.version('matimo')} loads",
            )
        except Exception:  # noqa: BLE001 - source tree without dist metadata
            add(
                "runtime",
                "runtime.core",
                "pass",
                "matimo core loads (no dist metadata)",
            )
    try:
        import importlib.metadata as md  # noqa: PLC0415

        providers = sorted(
            d.metadata["Name"]
            for d in md.distributions()
            if d.metadata["Name"]
            and d.metadata["Name"].startswith("matimo-")
            and d.metadata["Name"] != "matimo-cli"
        )
    except Exception:  # noqa: BLE001
        providers = []
    add(
        "runtime",
        "runtime.packages",
        "pass" if providers else "warn",
        f"matimo-* packages installed: {', '.join(providers)}"
        if providers
        else "No matimo-* provider packages installed",
        'Run "matimo install slack" to add a provider',
    )

    # ─── config / policy ─────────────────────────────────────────────────
    policy = _PolicyView()
    explicit_policy = (
        resolve_from_root(options.policy_path) if options.policy_path else None
    )
    discovered_policy = next(
        (
            root / name
            for name in ("policy.yaml", "policy.yml")
            if (root / name).exists()
        ),
        None,
    )
    policy_path = explicit_policy or discovered_policy

    if policy_path is None:
        add(
            "config",
            "config.policy-missing",
            "warn",
            "No policy.yaml found — SDK defaults apply and are not pinned in version control",
            "Add policy.yaml (allowedDomains, allowedCredentials, enableHITL, …) "
            "and pass policy_file/policyFile to init()",
        )
    elif not policy_path.exists():
        add(
            "config",
            "config.policy-missing",
            "error",
            f"Policy file not found: {policy_path}",
        )
    elif yaml is None:
        add(
            "config",
            "config.policy-parse",
            "error",
            "PyYAML could not be loaded to read the policy file",
        )
    else:
        raw: dict[str, Any] = {}
        parsed_ok = True
        try:
            doc = yaml.safe_load(policy_path.read_text(encoding="utf-8")) or {}
            if not isinstance(doc, dict):
                raise ValueError("policy file is not a YAML mapping")
            raw = doc
        except Exception as exc:  # noqa: BLE001
            parsed_ok = False
            add(
                "config",
                "config.policy-parse",
                "error",
                f"Policy file {policy_path.name} is invalid YAML: {str(exc).splitlines()[0]}",
            )
        if parsed_ok:
            try:
                rel_policy = str(policy_path.relative_to(root))
            except ValueError:
                rel_policy = str(policy_path)
            add("config", "config.policy-found", "pass", f"Policy file: {rel_policy}")
            unknown_keys = [k for k in raw if k not in _KNOWN_POLICY_KEYS]
            if unknown_keys:
                add(
                    "config",
                    "config.policy-unknown-keys",
                    "warn",
                    f"Unknown policy key(s) silently ignored by the SDK: {', '.join(unknown_keys)}",
                    "Check for typos against the policy.yaml schema",
                )
            policy_invalid_reported = False
            if core:
                try:
                    load_policy_from_file(policy_path)
                except Exception as exc:  # noqa: BLE001
                    policy_invalid_reported = True
                    add(
                        "config",
                        "config.policy-invalid",
                        "error",
                        "Policy file fails SDK validation: "
                        + " ".join(str(exc).splitlines()[:3]),
                    )
            # Value checks the Python loader does not enforce (TS zod does):
            # flag them here so both doctors report the same gaps.
            if not policy_invalid_reported:
                invalid_values = []
                gov = raw.get("governanceMode", raw.get("governance_mode"))
                if gov is not None and gov not in ("secure", "legacy"):
                    invalid_values.append(f"governanceMode={gov!r}")
                hitl_value = raw.get("hitlMinRiskLevel", raw.get("hitl_min_risk_level"))
                if hitl_value is not None and hitl_value not in _RISK_RANK:
                    invalid_values.append(f"hitlMinRiskLevel={hitl_value!r}")
                quarantine_value = raw.get(
                    "quarantineRiskLevels", raw.get("quarantine_risk_levels")
                )
                if isinstance(quarantine_value, list):
                    invalid_values += [
                        f"quarantineRiskLevels entry {q!r}"
                        for q in quarantine_value
                        if q not in _RISK_RANK
                    ]
                methods_value = raw.get(
                    "allowedHttpMethods", raw.get("allowed_http_methods")
                )
                if isinstance(methods_value, list):
                    valid_methods = {
                        "GET",
                        "POST",
                        "PUT",
                        "PATCH",
                        "DELETE",
                        "HEAD",
                        "OPTIONS",
                    }
                    invalid_values += [
                        f"allowedHttpMethods entry {m!r}"
                        for m in methods_value
                        if str(m).upper() not in valid_methods
                    ]
                if invalid_values:
                    add(
                        "config",
                        "config.policy-invalid",
                        "error",
                        "Policy file has invalid value(s): "
                        + ", ".join(invalid_values),
                    )

            def get(camel: str, snake: str) -> Any:  # noqa: ANN401
                return raw.get(camel, raw.get(snake))

            def as_strings(value: Any) -> list[str] | None:  # noqa: ANN401
                return [str(x) for x in value] if isinstance(value, list) else None

            policy.governance_mode = (
                "legacy"
                if get("governanceMode", "governance_mode") == "legacy"
                else "secure"
            )
            if policy.governance_mode == "legacy":
                add(
                    "config",
                    "config.governance-legacy",
                    "warn",
                    "governanceMode is 'legacy': DELETE/command tools do not ask for approval by default",
                    "Remove governanceMode (secure is the default) or set it to 'secure'",
                )
            policy.enable_hitl = get("enableHITL", "enable_hitl") is True
            quarantine = [
                r
                for r in (
                    as_strings(get("quarantineRiskLevels", "quarantine_risk_levels"))
                    or []
                )
                if r in _RISK_RANK
            ]
            quarantine_present = (
                get("quarantineRiskLevels", "quarantine_risk_levels") is not None
            )
            hitl_min = get("hitlMinRiskLevel", "hitl_min_risk_level")
            if isinstance(hitl_min, str) and hitl_min in _RISK_RANK:
                policy.hitl_threshold = hitl_min
            elif quarantine:
                policy.hitl_threshold = min(quarantine, key=lambda r: _RISK_RANK[r])
            if quarantine_present and not quarantine:
                add(
                    "config",
                    "config.quarantine-empty",
                    "warn",
                    "quarantineRiskLevels is empty: agent-created tools are never quarantined for HITL review",
                )
            if (
                policy.enable_hitl
                and _RISK_RANK[policy.hitl_threshold] > _RISK_RANK["medium"]
            ):
                add(
                    "config",
                    "config.hitl-threshold-high",
                    "warn",
                    f"HITL quarantine starts at '{policy.hitl_threshold}': medium-risk writes are not quarantined",
                    "Set hitlMinRiskLevel: medium (or lower) so write tools pause for a human",
                )
            if not policy.enable_hitl:
                add(
                    "config",
                    "config.hitl-disabled",
                    "info",
                    "enableHITL is off: no quarantine gate; per-call approval (on_approval) is the only human gate",
                )
            policy.allow_command_tools = (
                get("allowCommandTools", "allow_command_tools") is True
            )
            policy.allow_function_tools = (
                get("allowFunctionTools", "allow_function_tools") is True
            )
            if policy.allow_command_tools:
                add(
                    "config",
                    "config.allow-command-tools",
                    "warn",
                    "allowCommandTools is true: agent-created tools may run shell commands",
                )
            if policy.allow_function_tools:
                add(
                    "config",
                    "config.allow-function-tools",
                    "warn",
                    "allowFunctionTools is true: agent-created tools may run arbitrary code",
                )
            policy.allowed_domains = as_strings(
                get("allowedDomains", "allowed_domains")
            )
            if policy.allowed_domains is None:
                add(
                    "config",
                    "config.allowed-domains-unset",
                    "info",
                    "allowedDomains is not set: agent-created HTTP tools may target any public domain",
                )
            elif "*" in policy.allowed_domains:
                add(
                    "config",
                    "config.allowed-domains-wildcard",
                    "warn",
                    "allowedDomains contains '*': the domain allowlist allows everything",
                )
            policy.allowed_credentials = as_strings(
                get("allowedCredentials", "allowed_credentials")
            )
            if policy.allowed_credentials is None:
                add(
                    "config",
                    "config.allowed-credentials-unset",
                    "info",
                    "allowedCredentials is not set: agent-created tools may reference any credential env var",
                )
            elif "*" in policy.allowed_credentials:
                add(
                    "config",
                    "config.allowed-credentials-wildcard",
                    "warn",
                    "allowedCredentials contains '*': agent-created tools may reference any credential",
                )
            methods = as_strings(get("allowedHttpMethods", "allowed_http_methods"))
            if methods:
                policy.allowed_http_methods = [m.upper() for m in methods]
            if "DELETE" in policy.allowed_http_methods:
                add(
                    "config",
                    "config.delete-allowed",
                    "warn",
                    "allowedHttpMethods includes DELETE: agent-created tools may delete remote resources",
                )
            namespaces = as_strings(get("protectedNamespaces", "protected_namespaces"))
            if namespaces is not None and "matimo_" not in namespaces:
                add(
                    "config",
                    "config.protected-namespaces",
                    "error",
                    "protectedNamespaces does not include 'matimo_': agent-created tools could shadow built-in meta-tools",
                )
            if get("approvalTtlSeconds", "approval_ttl_seconds") is None:
                add(
                    "config",
                    "config.approval-ttl-unset",
                    "info",
                    "approvalTtlSeconds is not set: tool approvals never expire",
                )

    # ─── tools ───────────────────────────────────────────────────────────
    tool_dir_names = options.tool_paths or ["tools", "matimo-tools"]
    tool_dirs = [
        resolve_from_root(d)
        for d in tool_dir_names
        if options.tool_paths is not None or resolve_from_root(d).exists()
    ]
    definition_files: list[Path] = []
    for directory in tool_dirs:
        if directory.exists():
            definition_files.extend(
                _walk_files(directory, 4, lambda f: f.name == "definition.yaml")
            )
    for name in options.tool_paths or []:
        if not resolve_from_root(name).exists():
            add(
                "tools",
                "tools.path-missing",
                "error",
                f"Tools directory not found: {name}",
            )

    approval_tools: list[str] = []
    seen_names: dict[str, str] = {}
    valid_tools = 0
    if not definition_files:
        add(
            "tools",
            "tools.none-found",
            "info",
            "No project tool definitions found (tools/, matimo-tools/)",
            "Pass --tools <dir> if your definitions live elsewhere; installed provider tools are not scanned",
        )
    for file in definition_files:
        try:
            rel = str(file.relative_to(root))
        except ValueError:
            rel = str(file)
        text = file.read_text(encoding="utf-8")
        try:
            if yaml is None:
                raise ValueError("PyYAML could not be loaded")
            parsed = yaml.safe_load(text)
        except Exception as exc:  # noqa: BLE001
            add(
                "tools",
                "tools.invalid-yaml",
                "error",
                f"{rel}: invalid YAML — {str(exc).splitlines()[0]}",
            )
            continue
        try:
            if not core:
                raise ValueError("matimo core could not be imported")
            tool = ToolDefinition.model_validate(parsed)
        except Exception as exc:  # noqa: BLE001
            add(
                "tools",
                "tools.invalid-definition",
                "error",
                f"{rel}: invalid tool definition — {' '.join(str(exc).splitlines()[:3])}",
            )
            continue
        valid_tools += 1
        raw_tool: dict[str, Any] = parsed if isinstance(parsed, dict) else {}
        if tool.name in seen_names:
            add(
                "tools",
                "tools.duplicate-name",
                "error",
                f"Duplicate tool name '{tool.name}': {seen_names[tool.name]} and {rel}",
            )
        else:
            seen_names[tool.name] = rel
        if tool.risk is None:
            add(
                "tools",
                "tools.risk-missing",
                "warn",
                f"{tool.name} ({rel}) declares no risk: classification falls back to execution type/method",
                "Add an explicit risk: low|medium|high|critical to the YAML",
            )
        elif tool.risk not in _RISK_RANK:
            add(
                "tools",
                "tools.risk-invalid",
                "error",
                f"{tool.name} ({rel}) declares invalid risk '{tool.risk}'",
            )
        try:
            risk = str(classify_execution_risk(tool))
        except Exception:  # noqa: BLE001 - invalid declared risk, reported above
            risk = "high"
        needs_approval = bool(
            definition_requires_approval(tool, policy.governance_mode)  # type: ignore[arg-type]
        )
        if needs_approval:
            approval_tools.append(tool.name)
        hitl_covers = (
            policy.enable_hitl and _RISK_RANK[risk] >= _RISK_RANK[policy.hitl_threshold]
        )
        if (
            _RISK_RANK[risk] >= _RISK_RANK["medium"]
            and not needs_approval
            and not hitl_covers
        ):
            explicit_opt_out = raw_tool.get("requires_approval") is False
            add(
                "tools",
                "tools.approval-opt-out" if explicit_opt_out else "tools.approval-gap",
                "error" if _RISK_RANK[risk] >= _RISK_RANK["high"] else "warn",
                f"{tool.name} is {risk}-risk but sets requires_approval: false — it runs unasked"
                if explicit_opt_out
                else f"{tool.name} is {risk}-risk and would run unasked: no requires_approval "
                "and HITL quarantine does not cover it",
                "Set requires_approval: true, or enable HITL quarantine at or below this risk level",
            )
        for name in sorted(set(_PLACEHOLDER_RE.findall(text))):
            if not _is_auth_var(name):
                continue
            if not env.get(name):
                add(
                    "tools",
                    "tools.missing-env",
                    "error",
                    f"{tool.name} needs env var {name}, which is not set",
                )
            if policy.allowed_credentials and name not in policy.allowed_credentials:
                add(
                    "tools",
                    "tools.credential-not-allowed",
                    "warn",
                    f"{tool.name} references credential {name}, which is not in allowedCredentials",
                )
        execution = tool.execution
        if execution.type == "http":
            method = str(getattr(execution, "method", "")).upper()
            if method and method not in policy.allowed_http_methods:
                add(
                    "tools",
                    "tools.method-not-allowed",
                    "warn",
                    f"{tool.name} uses {method}, which is not in allowedHttpMethods "
                    f"({', '.join(policy.allowed_http_methods)}) — agent-created tools like this would be blocked at creation",
                )
            url = getattr(execution, "url", None)
            if policy.allowed_domains and url:
                from urllib.parse import urlparse  # noqa: PLC0415

                host = urlparse(re.sub(r"\{\w+\}", "x", url)).hostname
                if not host:
                    add(
                        "tools",
                        "tools.url-unparseable",
                        "warn",
                        f"{tool.name} has an unparseable URL: {url}",
                    )
                elif not any(
                    host == d or host.endswith(f".{d}") for d in policy.allowed_domains
                ):
                    add(
                        "tools",
                        "tools.domain-not-allowed",
                        "warn",
                        f"{tool.name} targets {host}, which is not in allowedDomains",
                    )
        if execution.type == "command" and not policy.allow_command_tools:
            add(
                "tools",
                "tools.command-tool",
                "info",
                f"{tool.name} is a command tool; allowCommandTools is false, so agent-created "
                "copies would be blocked (developer-authored tools still run behind approval)",
            )
        if execution.type == "function" and not policy.allow_function_tools:
            add(
                "tools",
                "tools.function-tool",
                "info",
                f"{tool.name} is a function tool; allowFunctionTools is false, so agent-created copies would be blocked",
            )
    if valid_tools > 0:
        add(
            "tools",
            "tools.summary",
            "pass",
            f"{valid_tools} tool definition(s) valid; {len(approval_tools)} require per-call approval",
        )

    # ─── reviewer wiring ─────────────────────────────────────────────────
    def _is_source(f: Path) -> bool:
        if f.suffix not in (".ts", ".tsx", ".js", ".mjs", ".cjs", ".py"):
            return False
        try:
            parts = f.relative_to(root).parts
        except ValueError:
            parts = f.parts
        return not any(p in ("examples", "test", "tests", "docs") for p in parts)

    source_files = _walk_files(root, 6, _is_source)[:500]
    init_found = on_approval_found = on_hitl_found = audit_sink_found = False
    for file in source_files:
        try:
            if file.stat().st_size > 512 * 1024:
                continue
            text = file.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        if re.search(r"MatimoInstance\.init|Matimo\.init", text):
            init_found = True
        if re.search(
            r"onApproval|on_approval|setApprovalCallback|set_approval_callback", text
        ):
            on_approval_found = True
        if re.search(r"onHITL|on_hitl", text):
            on_hitl_found = True
        if re.search(r"auditSink|audit_sink|JsonlFileSink", text):
            audit_sink_found = True

    auto_approve = env.get("MATIMO_AUTO_APPROVE", "").lower() == "true"
    if auto_approve:
        add(
            "reviewer",
            "reviewer.auto-approve",
            "warn",
            "MATIMO_AUTO_APPROVE=true: every approval request is granted without a human seeing it",
            "Use only in CI/tests; unset it wherever a human should decide",
        )
    patterns = [
        p.strip()
        for p in env.get("MATIMO_APPROVED_PATTERNS", "").split(",")
        if p.strip()
    ]
    if "*" in patterns:
        add(
            "reviewer",
            "reviewer.approved-patterns-wildcard",
            "error",
            "MATIMO_APPROVED_PATTERNS contains '*': every tool is pre-approved unseen",
        )
    elif patterns:
        covered = [
            name
            for name in approval_tools
            if any(_glob_matches(p, name) for p in patterns)
        ]
        add(
            "reviewer",
            "reviewer.approved-patterns",
            "warn" if covered else "info",
            f"MATIMO_APPROVED_PATTERNS pre-approves approval-required tool(s) unseen: {', '.join(covered)}"
            if covered
            else f"MATIMO_APPROVED_PATTERNS set ({', '.join(patterns)}); no approval-required project tool matches",
        )
    patterns_cover_all = bool(approval_tools) and all(
        any(_glob_matches(p, name) for p in patterns) for name in approval_tools
    )

    if approval_tools and not auto_approve and not patterns_cover_all:
        if on_approval_found:
            add(
                "reviewer",
                "reviewer.on-approval",
                "pass",
                f"Reviewer wired: onApproval/on_approval found in source for {len(approval_tools)} approval-required tool(s)",
            )
        elif init_found:
            add(
                "reviewer",
                "reviewer.on-approval-missing",
                "error",
                f"{len(approval_tools)} tool(s) require approval ({', '.join(approval_tools)}) "
                "but no onApproval/on_approval wiring was found in source — those calls will fail closed",
                "Pass on_approval to Matimo.init() (onApproval in TypeScript), wired to a human",
            )
        else:
            add(
                "reviewer",
                "reviewer.unverified",
                "warn",
                f"{len(approval_tools)} tool(s) require approval but no Matimo init() call was found under the root to verify reviewer wiring",
                "Pass --root <app dir>, or confirm onApproval/on_approval is wired where init() runs",
            )
    elif not approval_tools:
        add(
            "reviewer",
            "reviewer.none-needed",
            "info",
            "No project tool requires per-call approval; reviewer wiring not checked against tools",
        )
    if policy.enable_hitl:
        if on_hitl_found:
            add(
                "reviewer",
                "reviewer.on-hitl",
                "pass",
                "HITL reviewer wired: onHITL/on_hitl found in source",
            )
        elif init_found:
            add(
                "reviewer",
                "reviewer.on-hitl-missing",
                "error",
                "enableHITL is on but no onHITL/on_hitl wiring was found in source — quarantined tools will be rejected by default",
                "Pass on_hitl to Matimo.init() (onHITL in TypeScript), or turn enableHITL off",
            )
        else:
            add(
                "reviewer",
                "reviewer.on-hitl-unverified",
                "warn",
                "enableHITL is on but no Matimo init() call was found under the root to verify onHITL/on_hitl wiring",
            )
    approval_secret = env.get("MATIMO_APPROVAL_SECRET")
    if not approval_secret:
        add(
            "reviewer",
            "reviewer.approval-secret-missing",
            "warn",
            "MATIMO_APPROVAL_SECRET is not set: agent-created tool approvals use an ephemeral secret and do not survive restarts",
            "Set a stable MATIMO_APPROVAL_SECRET in the environment (never commit it)",
        )
    elif len(approval_secret) < 16:
        add(
            "reviewer",
            "reviewer.approval-secret-short",
            "warn",
            "MATIMO_APPROVAL_SECRET is shorter than 16 characters",
        )
    else:
        add(
            "reviewer",
            "reviewer.approval-secret",
            "pass",
            "MATIMO_APPROVAL_SECRET is set",
        )

    # ─── audit ───────────────────────────────────────────────────────────
    explicit_audit = (
        resolve_from_root(options.audit_log_path) if options.audit_log_path else None
    )
    discovered_audit = next(
        (
            root / p
            for p in ("matimo-audit.jsonl", "logs/matimo-audit.jsonl", "audit.jsonl")
            if (root / p).exists()
        ),
        None,
    )
    audit_path = explicit_audit or discovered_audit
    if audit_path is None:
        add(
            "audit",
            "audit.none-found",
            "info" if audit_sink_found else "warn",
            "An audit sink is wired in source but no audit log file was found yet"
            if audit_sink_found
            else "No audit log found and no auditSink/audit_sink wiring in source: governed calls leave no durable record",
            "Pass audit_sink=JsonlFileSink(path) to init() (auditSink in TypeScript), or --audit-log <path>",
        )
    elif not audit_path.exists():
        add("audit", "audit.missing", "error", f"Audit log not found: {audit_path}")
    elif not core:
        add(
            "audit",
            "audit.unverifiable",
            "error",
            "Audit log found but matimo core could not be imported to verify it",
        )
    else:
        try:
            result = verify_audit_log(audit_path)
        except Exception as exc:  # noqa: BLE001 - malformed anchor etc.
            from types import SimpleNamespace

            result = SimpleNamespace(valid=False, entries=0, reason=str(exc))
        try:
            rel_audit = str(audit_path.relative_to(root))
        except ValueError:
            rel_audit = str(audit_path)
        if not result.valid:
            add(
                "audit",
                "audit.invalid",
                "error",
                f"Audit log {rel_audit} fails verification after {result.entries} entries: "
                f"{result.reason or 'invalid chain'}",
            )
        else:
            add(
                "audit",
                "audit.valid",
                "pass",
                f"Audit log {rel_audit} verifies ({result.entries} entries)",
            )
        # Chain-head anchor: checked even when verification fails, because
        # anchor-aware verification reports truncation/mismatch/malformed
        # anchors as a generic invalid result and doctor's stable check ids
        # must still name the specific problem.
        # Checked here directly so doctor also catches truncation on logs
        # verified by an SDK without anchor-aware verification.
        anchor_path = Path(f"{audit_path}.anchor.json")
        if not anchor_path.exists():
            add(
                "audit",
                "audit.unanchored",
                "warn",
                "Audit log has no chain-head anchor (<log>.anchor.json): deleting its last "
                "lines (tail truncation) would still verify",
                "Write the log with a current JsonlFileSink, which anchors every entry; "
                "sign anchors with MATIMO_AUDIT_ANCHOR_SECRET",
            )
        else:
            try:
                anchor = json.loads(anchor_path.read_text(encoding="utf-8"))
                lines = [
                    ln
                    for ln in audit_path.read_text(encoding="utf-8").split("\n")
                    if ln.strip()
                ]
                last_hash = json.loads(lines[-1]).get("hash") if lines else "0" * 64
                anchor_entries = anchor.get("entries")
                anchor_head = anchor.get("headHash")
                if not isinstance(anchor_entries, int) or not isinstance(
                    anchor_head, str
                ):
                    add(
                        "audit",
                        "audit.anchor-malformed",
                        "error",
                        "Audit anchor file is malformed",
                    )
                elif result.entries < anchor_entries:
                    add(
                        "audit",
                        "audit.truncated",
                        "error",
                        f"Audit log tail truncated: anchor commits to {anchor_entries} "
                        f"entries but log has {result.entries}",
                    )
                elif result.entries == anchor_entries and last_hash != anchor_head:
                    add(
                        "audit",
                        "audit.anchor-mismatch",
                        "error",
                        "Audit log head does not match its anchor (chain rewritten)",
                    )
                elif result.entries > anchor_entries:
                    add(
                        "audit",
                        "audit.ahead-of-anchor",
                        "warn",
                        f"Audit log has {result.entries - anchor_entries} entries beyond its "
                        f"anchor ({anchor_entries}) — crash during write, or unanchored appends",
                    )
                elif result.valid:
                    add(
                        "audit",
                        "audit.anchored",
                        "pass",
                        f"Audit log is anchored at {anchor_entries} entries; tail truncation would be detected",
                    )
                if (
                    isinstance(anchor, dict)
                    and anchor.get("signature") is not None
                    and not env.get("MATIMO_AUDIT_ANCHOR_SECRET")
                ):
                    add(
                        "audit",
                        "audit.anchor-signed-unverified",
                        "warn",
                        "Audit anchor is signed but MATIMO_AUDIT_ANCHOR_SECRET is not set here, "
                        "so doctor cannot verify the signature",
                    )
            except Exception as exc:  # noqa: BLE001
                add(
                    "audit",
                    "audit.anchor-malformed",
                    "error",
                    f"Audit anchor file could not be read: {str(exc).splitlines()[0]}",
                )

    errors = sum(1 for c in checks if c.severity == "error")
    warnings = sum(1 for c in checks if c.severity == "warn")
    return DoctorReport(
        ok=errors == 0 and (not options.strict or warnings == 0),
        strict=options.strict,
        root=str(root),
        errors=errors,
        warnings=warnings,
        checks=checks,
    )


_CATEGORY_TITLES = {
    "runtime": "Runtime",
    "config": "Config / policy",
    "tools": "Tools",
    "reviewer": "Reviewer wiring",
    "audit": "Audit",
}
_SEVERITY_ICONS = {"pass": "✅", "info": "ℹ️ ", "warn": "⚠️ ", "error": "❌"}


def format_doctor_report(report: DoctorReport) -> str:
    lines = ["\n🩺 Matimo Doctor — Checking your setup...\n"]
    for category, title in _CATEGORY_TITLES.items():
        in_category = [c for c in report.checks if c.category == category]
        if not in_category:
            continue
        lines.append(f"{title}:")
        for check in in_category:
            lines.append(f"  {_SEVERITY_ICONS[check.severity]} {check.message}")
            if check.hint and check.severity != "pass":
                lines.append(f"     {check.hint}")
        lines.append("")
    lines.append("─" * 60)
    if report.errors == 0 and report.warnings == 0:
        lines.append("\n✅ Matimo is ready! No issues found.\n")
    else:
        if report.errors > 0:
            lines.append(
                f"\n❌ {report.errors} error(s) found — fix before using Matimo."
            )
        if report.warnings > 0:
            lines.append(
                f"⚠️  {report.warnings} warning(s) found"
                f"{' (failing: --strict)' if report.strict else ''}."
            )
        lines.append("")
    return "\n".join(lines)


def doctor_command(args: list[str] | None = None) -> DoctorReport | None:
    try:
        options = parse_doctor_args(args or [])
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(2)
    if options.help:
        print(DOCTOR_HELP)
        return None
    report = run_doctor(options)
    if options.json:
        print(json.dumps(report.to_dict(), indent=2))
    else:
        print(format_doctor_report(report))
    if not report.ok:
        sys.exit(1)
    return report
