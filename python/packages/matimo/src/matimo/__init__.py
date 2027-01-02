"""
Matimo meta-package: Re-exports matimo-core public API.

Install with: pip install matimo

This meta-package declares dependencies on matimo-core and matimo-cli,
providing a single installation point that gives you the complete Matimo SDK.

Write tools once in YAML, use them everywhere via TypeScript SDK, Python SDK,
CLI, or MCP.

Usage:
    from matimo import Matimo
    matimo = await Matimo.init('./tools')
    result = await matimo.execute('my_tool', {'param': 'value'})
"""
from __future__ import annotations

import pkgutil

# Extend __path__ so this package namespace merges with matimo-core's files
# in site-packages. This allows `from matimo.instance import Matimo` to resolve
# even when this meta-package's directory doesn't contain instance.py.
# Must happen before any matimo.* sub-imports below.
__path__ = pkgutil.extend_path(__path__, __name__)  # type: ignore[assignment]

try:
    from importlib.metadata import version as _pkg_version
    __version__ = _pkg_version("matimo")
except Exception:
    __version__ = "0.6.0"  # fallback for editable / source installs

# ---------------------------------------------------------------------------
# matimo-core re-exports
# All imports below are E402-suppressed because they must follow the
# pkgutil.extend_path() call above which extends __path__ at module level.
# ---------------------------------------------------------------------------

# Approval
from matimo.approval.channels import (  # noqa: E402
    ApprovalChannelRequest,
    EmailApprovalChannel,
    MobilePushApprovalChannel,
    MultiChannelApprovalChannel,
    TeamsApprovalChannel,
    TelegramApprovalChannel,
    create_approval_callback,
    parse_approval_decision,
    redact_params,
)
from matimo.approval.handler import (  # noqa: E402
    ApprovalCallback,
    ApprovalDecision,
    ApprovalHandler,
    ApprovalRequest,
    definition_requires_approval,
    get_global_approval_handler,
    is_waiver_strict_mode,
    set_global_approval_handler,
)
from matimo.approval.async_approval import (  # noqa: E402
    DEFAULT_ASYNC_APPROVAL_TTL_SECONDS,
    MAX_ASYNC_APPROVAL_TTL_SECONDS,
    AsyncApprovalRecord,
    AsyncApprovalStatus,
    AsyncApprovalStore,
    AsyncApprovalTicket,
    AsyncApprovalView,
    hash_approval_params,
    hash_approval_token,
    sign_approval_snapshot,
)

# Auth
from matimo.auth.injection import extract_parameter_placeholders, inject_auth_parameters  # noqa: E402
from matimo.auth.oauth2_config import (  # noqa: E402
    AuthorizationOptions,
    OAuth2Config,
    OAuth2Token,
    TokenResponse,
)
from matimo.auth.oauth2_handler import OAuth2Handler  # noqa: E402
from matimo.auth.oauth2_provider_loader import OAuth2ProviderLoader  # noqa: E402

# Core loading + registry
from matimo.core.loader import ToolLoader  # noqa: E402

# Core models
from matimo.core.models import (  # noqa: E402
    AuthConfig,
    AuthType,
    BundledResources,
    CommandExecution,
    ExecuteOptions,
    ExecutionResult,
    FunctionExecution,
    HttpExecution,
    OutputSchema,
    Parameter,
    ParameterEncoding,
    ParameterEncodingConfig,
    ParameterEncodingType,
    ParameterType,
    ParsedSkill,
    PolicyContext,
    ProviderDefinition,
    RateLimitConfig,
    SearchSkillsOptions,
    SkillContentOptions,
    SkillDefinition,
    SkillFrontmatter,
    SkillSection,
    SkillSummary,
    ToolDefinition,
    ToolExample,
    ToolStatus,
    ValidationError,
    ValidationResult,
)
from matimo.core.parameter_validation import (  # noqa: E402
    assert_valid_tool_parameters,
    validate_tool_parameters,
)
from matimo.core.registry import ToolRegistry  # noqa: E402

# Skills
from matimo.core.skill_content_parser import (  # noqa: E402
    ParsedSkillContent,
    extract_skill_content,
    list_skill_sections,
    parse_skill_sections,
)
from matimo.core.skill_loader import SkillLoader, extract_skill_metadata, parse_skill_content  # noqa: E402
from matimo.core.skill_registry import SemanticSearchResult, SkillRegistry  # noqa: E402
from matimo.core.tfidf_embedding import (  # noqa: E402
    EmbeddingProvider,
    TfIdfEmbeddingProvider,
    cosine_similarity,
)

# Decorators
from matimo.decorators import (  # noqa: E402
    get_global_matimo_instance,
    set_global_matimo_instance,
    tool,
)

# Encodings
from matimo.encodings.parameter_encoding import apply_parameter_encodings  # noqa: E402

# Errors
from matimo.errors import (  # noqa: E402
    ERROR_REDACTED,
    ErrorCode,
    MatimoError,
    SanitizedCauseError,
    create_execution_error,
    create_validation_error,
    from_http_error,
    redact_sensitive_text,
    sanitize_error_cause,
    sanitize_error_value,
)

# Executors
from matimo.executors.command_executor import CommandExecutor  # noqa: E402
from matimo.executors.function_executor import FunctionExecutor, FunctionToolContext  # noqa: E402
from matimo.executors.http_executor import HttpExecutor  # noqa: E402

# Main entry point + sync API
from matimo.instance import InitOptions, Matimo, ReloadResult, matimo  # noqa: E402

# Logging
from matimo.logging import (  # noqa: E402
    MatimoLogger,
    get_global_matimo_logger,
    set_global_matimo_logger,
    setup_logger,
)

# MCP
from matimo.mcp.secrets import (  # noqa: E402
    AwsSecretsManagerResolver,
    DotenvSecretResolver,
    EnvSecretResolver,
    SecretResolverChain,
    VaultSecretResolver,
    create_resolver_chain,
)
from matimo.mcp.server import MCPServer, MCPServerOptions, create_mcp_server  # noqa: E402
from matimo.mcp.tool_converter import convert_parameters_to_mcp_schema  # noqa: E402

# Policy
from matimo.policy.approval_manifest import (  # noqa: E402
    MIN_APPROVAL_SECRET_LENGTH,
    ApprovalManifest,
    ApprovalRecord,
    approval_secret_problem,
    timing_safe_equal_strings,
)
from matimo.policy.audit_sink import (  # noqa: E402
    AUDIT_ANCHOR_SECRET_ENV,
    AUDIT_GENESIS_HASH,
    AuditAnchor,
    AuditAnchorStore,
    AuditLogVerification,
    AuditSink,
    FileAuditAnchorStore,
    JsonlFileSink,
    create_audit_anchor,
    default_audit_anchor_path,
    hash_audit_entry,
    redact_secrets,
    verify_audit_log,
)
from matimo.policy.content_validator import ContentViolation, validate_tool_content  # noqa: E402
from matimo.policy.default_policy import DefaultPolicyEngine, PolicyEngine, get_tier_for_tool  # noqa: E402
from matimo.policy.evidence import (  # noqa: E402
    EVIDENCE_FORMAT,
    EvidenceBundleVerification,
    build_evidence_bundle,
    evidence_to_csv,
    export_evidence_bundle,
    read_audit_log,
    verify_evidence_bundle,
)
from matimo.policy.denial import (  # noqa: E402
    DENIAL_CODES,
    DenialCode,
    DenialInput,
    SafeAlternative,
    StructuredDenial,
    build_denial,
    default_safe_alternative,
    denial_code_for_policy_reason,
    denial_details,
    get_denial,
    is_denial,
)
from matimo.policy.delegation import (  # noqa: E402
    DelegatedAgent,
    DelegationGrant,
    attenuation_problems,
    resolve_delegation,
    risk_rank,
    tool_pattern_is_subset,
    tool_pattern_matches,
)
from matimo.policy.idempotency import IdempotencyStore, idempotency_principal, params_fingerprint  # noqa: E402
from matimo.policy.integrity_tracker import IntegrityAction, ToolIntegrityTracker  # noqa: E402
from matimo.policy.packs import (  # noqa: E402
    PolicyPack,
    PolicyPackEvaluation,
    PolicyPackRule,
    create_policy_pack,
    evaluate_policy_pack,
    evaluate_policy_packs,
    get_policy_pack,
    is_read_only_tool_name,
    list_policy_packs,
)
from matimo.policy.otel import OtelAuditSink, OtelSpanData, event_to_span  # noqa: E402
from matimo.policy.budgets import BudgetDecision, BudgetGuard, KillSwitch  # noqa: E402
from matimo.policy.policy_loader import load_policy_from_file  # noqa: E402
from matimo.policy.preview import (  # noqa: E402
    ChangeKind,
    DiffPreview,
    ExecutionReceipt,
    PreviewChange,
    PreviewDeclaration,
    UndoDeclaration,
    build_preview,
    normalize_change,
    render_template,
    resolve_undo_params,
    validate_preview_undo,
)
from matimo.policy.preflight import (  # noqa: E402
    PreflightCode,
    PreflightDecision,
    PreflightDiffEntry,
    PreflightInput,
    PreflightLimitExceeded,
    PreflightOptions,
    PreflightParameterError,
    PreflightResult,
    PreflightSafeAlternative,
    check_preflight_parameters,
    evaluate_preflight,
)
from matimo.policy.risk_classifier import (  # noqa: E402
    classify_execution_risk,
    classify_risk,
    meets_risk_threshold,
)
from matimo.policy.simulator import (  # noqa: E402
    RecordedCall,
    SimulationGate,
    SimulationOutcome,
    SimulationReport,
    SimulationResult,
    SimulationSummary,
    format_simulation_report,
    parse_recorded_calls,
    parse_tool_definitions,
    simulate_policy,
)
from matimo.policy.shadow import (  # noqa: E402
    ShadowDecisionKind,
    ShadowGate,
    assert_enforcement_mode,
    classify_shadow_decision,
)
from matimo.policy.types import (  # noqa: E402
    EnforcementMode,
    GovernanceMode,
    HITLCallback,
    HITLRequest,
    MatimoEvent,
    MatimoEventHandler,
    PolicyAllowed,
    PolicyConfig,
    PolicyDecision,
    PolicyDenied,
    PolicyPendingApproval,
    PolicyTier,
    RiskLevel,
)
from matimo.sync import MatimoSync  # noqa: E402

# ---------------------------------------------------------------------------
# Integrations — lazy wrappers so optional deps (langchain-core, crewai) are
# only imported when the function is actually called, matching matimo-core's
# own behaviour and avoiding ImportError at package import time.
# ---------------------------------------------------------------------------


def convert_tools_to_langchain(
    tools: list[ToolDefinition],
    matimo_instance: Matimo,
    credentials: dict[str, str] | None = None,
) -> list[object]:  # noqa: ANN401 — return type is langchain StructuredTool, optional dep
    """Convert Matimo tools to LangChain StructuredTool list. Requires langchain-core."""
    from matimo.integrations.langchain import convert_tools_to_langchain as _inner
    return _inner(tools, matimo_instance, credentials)


def get_skills_metadata(matimo_instance: Matimo) -> list[dict[str, str]]:
    """Return Level-1 metadata (name + description) for all available skills."""
    from matimo.integrations.langchain import get_skills_metadata as _inner
    return _inner(matimo_instance)


async def build_relevant_skill_prompt(
    matimo_instance: Matimo,
    query: str,
    *,
    top_k: int = 3,
    min_score: float = 0.3,
    header: str | None = None,
) -> str:
    """Build a per-request skill context prompt using TF-IDF semantic search."""
    from matimo.integrations.langchain import build_relevant_skill_prompt as _inner
    return await _inner(matimo_instance, query, top_k=top_k, min_score=min_score, header=header)


def convert_tools_to_crewai(
    tools: list[ToolDefinition],
    matimo_instance: Matimo,
    credentials: dict[str, str] | None = None,
) -> list[object]:  # noqa: ANN401 — return type is crewai BaseTool, optional dep
    """Convert Matimo tools to CrewAI BaseTool list. Requires crewai."""
    from matimo.integrations.crewai import convert_tools_to_crewai as _inner
    return _inner(tools, matimo_instance, credentials)


def convert_tools_to_agno(
    tools: list[ToolDefinition],
    matimo_instance: Matimo,
    credentials: dict[str, str] | None = None,
    **kwargs: object,
) -> list[object]:
    """Convert Matimo tools to Agno Function list. Requires agno."""
    from matimo.integrations.agno import convert_tools_to_agno as _inner
    return _inner(tools, matimo_instance, credentials, **kwargs)  # type: ignore[arg-type]


def MatimoTools(  # noqa: N802
    matimo_instance: Matimo,
    tools: list[ToolDefinition] | None = None,
    **kwargs: object,
) -> object:
    """Build an Agno Toolkit exposing governed Matimo tools. Requires agno.

    Named in CapWords to match Agno's <Name>Tools toolkit convention.
    """
    from matimo.integrations.agno import MatimoTools as _inner
    return _inner(matimo_instance, tools, **kwargs)  # type: ignore[arg-type]


def get_core_tools_path() -> str:
    """Return the absolute path to matimo-core's bundled tool definitions.

    Prefer package resource resolution so this works consistently for normal
    installs, editable installs, and zip-imported packages, with a filesystem
    fallback for environments where the resource path cannot be resolved.
    Aligned with the implementation in matimo-core.
    """
    import importlib.resources
    from pathlib import Path

    # Resolve via matimo.instance, which always lives in matimo-core (not in this
    # meta-package), so the path is correct for both wheels and editable installs.
    # importlib.resources.files("matimo") is intentionally avoided here because in
    # an editable install it resolves to the meta-package directory, not matimo-core.
    try:
        import matimo.instance as _instance_mod
        candidate = Path(_instance_mod.__file__).parent / "tools"
        if candidate.is_dir():
            return str(candidate)
    except Exception:
        pass

    # Secondary: package resource lookup (works reliably for published wheels)
    try:
        ref = importlib.resources.files("matimo") / "tools"
        candidate = Path(str(ref))
        if candidate.is_dir():
            return str(candidate)
    except Exception:
        pass

    raise FileNotFoundError("Could not locate matimo bundled tools directory")


from matimo.approval.routing import (  # noqa: E402
    ApprovalRoute,
    ApproverFn,
    ApproverTier,
    RoutedApprovalOptions,
    RoutingEvent,
    RoutingEventType,
    create_routed_approval_callback,
    resolve_route,
)
from matimo.approval.slack_approval import (  # noqa: E402
    SLACK_APPROVE_ACTION,
    SLACK_DENY_ACTION,
    MockSlackClient,
    RecordedSlackMessage,
    SlackActionPayload,
    SlackApprovalHandler,
    SlackApprovalOptions,
    SlackClient,
    SlackPostMessage,
    SlackWebClientOptions,
    build_slack_approval_blocks,
    create_slack_web_client,
)
from matimo.mcp.client_governance import (  # noqa: E402
    GovernedMcpClient,
    GovernedMcpClientOptions,
    McpClientLike,
    McpGovernanceEvent,
    McpGovernanceEventType,
    McpToolInfo,
    classify_mcp_tool_risk,
    govern_mcp_client,
)

__all__ = [
    # Core models
    "ToolDefinition", "Parameter", "ParameterType", "AuthConfig", "AuthType",
    "HttpExecution", "CommandExecution", "FunctionExecution",
    "OutputSchema", "RateLimitConfig", "ToolExample",
    "ParameterEncoding", "ParameterEncodingConfig", "ParameterEncodingType",
    "ToolStatus", "ExecutionResult", "ExecuteOptions", "PolicyContext",
    "ValidationError", "ValidationResult", "ParsedSkill", "SkillFrontmatter",
    "ProviderDefinition", "SkillDefinition", "SkillSummary", "SkillSection",
    "SkillContentOptions", "SearchSkillsOptions", "BundledResources",
    # Core
    "ToolLoader", "ToolRegistry",
    # Skills
    "SkillLoader", "SkillRegistry",
    "parse_skill_content", "extract_skill_metadata",
    "parse_skill_sections", "extract_skill_content", "list_skill_sections",
    "ParsedSkillContent", "SemanticSearchResult",
    "TfIdfEmbeddingProvider", "EmbeddingProvider", "cosine_similarity",
    # Executors
    "HttpExecutor", "CommandExecutor", "FunctionExecutor", "FunctionToolContext",
    # Auth
    "inject_auth_parameters", "extract_parameter_placeholders",
    "OAuth2Handler", "OAuth2ProviderLoader",
    "OAuth2Config", "OAuth2Token", "AuthorizationOptions", "TokenResponse",
    # Approval
    "ApprovalHandler", "ApprovalRequest", "ApprovalCallback", "ApprovalDecision",
    "get_global_approval_handler", "set_global_approval_handler",
    "definition_requires_approval", "is_waiver_strict_mode",
    "AsyncApprovalStore", "AsyncApprovalTicket", "AsyncApprovalView",
    "AsyncApprovalRecord", "AsyncApprovalStatus",
    "hash_approval_token", "hash_approval_params", "sign_approval_snapshot",
    "DEFAULT_ASYNC_APPROVAL_TTL_SECONDS", "MAX_ASYNC_APPROVAL_TTL_SECONDS",
    "ApprovalChannelRequest", "EmailApprovalChannel", "TeamsApprovalChannel",
    "TelegramApprovalChannel", "MobilePushApprovalChannel",
    "MultiChannelApprovalChannel", "create_approval_callback",
    "parse_approval_decision", "redact_params",
    # Encodings
    "apply_parameter_encodings",
    # Policy
    "PolicyEngine", "DefaultPolicyEngine", "PolicyConfig",
    "PolicyDecision", "PolicyAllowed", "PolicyDenied", "PolicyPendingApproval",
    "RiskLevel", "PolicyTier", "MatimoEvent", "MatimoEventHandler", "GovernanceMode",
    "EnforcementMode", "ShadowDecisionKind", "ShadowGate",
    "classify_shadow_decision", "assert_enforcement_mode",
    "HITLCallback", "HITLRequest", "ContentViolation", "validate_tool_content",
    "validate_tool_parameters", "assert_valid_tool_parameters",
    "classify_risk", "classify_execution_risk", "meets_risk_threshold",
    "get_tier_for_tool", "ToolIntegrityTracker", "IntegrityAction",
    "ApprovalManifest", "ApprovalRecord", "approval_secret_problem",
    "timing_safe_equal_strings", "MIN_APPROVAL_SECRET_LENGTH", "load_policy_from_file",
    "simulate_policy", "parse_recorded_calls", "parse_tool_definitions",
    "format_simulation_report", "RecordedCall", "SimulationOutcome",
    "SimulationGate", "SimulationResult", "SimulationSummary", "SimulationReport",
    "PolicyPack", "PolicyPackRule", "PolicyPackEvaluation",
    "list_policy_packs", "get_policy_pack", "create_policy_pack",
    "evaluate_policy_pack", "evaluate_policy_packs", "is_read_only_tool_name",
    "evaluate_preflight", "check_preflight_parameters",
    "PreflightResult", "PreflightOptions", "PreflightInput", "PreflightDecision",
    "PreflightCode", "PreflightDiffEntry", "PreflightSafeAlternative",
    "PreflightParameterError", "PreflightLimitExceeded",
    "EVIDENCE_FORMAT", "EvidenceBundleVerification", "build_evidence_bundle",
    "evidence_to_csv", "export_evidence_bundle", "read_audit_log",
    "verify_evidence_bundle", "OtelAuditSink", "OtelSpanData", "event_to_span",
    "build_denial", "denial_details", "denial_code_for_policy_reason",
    "default_safe_alternative", "get_denial", "is_denial", "DENIAL_CODES",
    "DenialCode", "DenialInput", "SafeAlternative", "StructuredDenial",
    "BudgetGuard", "BudgetDecision", "KillSwitch",
    "AuditSink", "JsonlFileSink", "AuditLogVerification", "verify_audit_log",
    "AuditAnchor", "AuditAnchorStore", "FileAuditAnchorStore",
    "create_audit_anchor", "default_audit_anchor_path",
    "redact_secrets", "hash_audit_entry", "AUDIT_GENESIS_HASH",
    "AUDIT_ANCHOR_SECRET_ENV",
    "PreviewDeclaration", "UndoDeclaration", "DiffPreview", "PreviewChange",
    "ChangeKind", "ExecutionReceipt", "build_preview", "normalize_change",
    "render_template", "resolve_undo_params", "validate_preview_undo",
    "DelegatedAgent", "DelegationGrant", "resolve_delegation",
    "attenuation_problems", "tool_pattern_matches", "tool_pattern_is_subset",
    "risk_rank", "IdempotencyStore", "params_fingerprint", "idempotency_principal",
    # MCP
    "MCPServer", "MCPServerOptions", "create_mcp_server",
    "convert_parameters_to_mcp_schema",
    "EnvSecretResolver", "DotenvSecretResolver",
    "VaultSecretResolver", "AwsSecretsManagerResolver",
    "SecretResolverChain", "create_resolver_chain",
    # Integrations
    "convert_tools_to_langchain", "get_skills_metadata",
    "build_relevant_skill_prompt", "convert_tools_to_crewai",
    "convert_tools_to_agno", "MatimoTools",
    # Decorators
    "tool", "set_global_matimo_instance", "get_global_matimo_instance",
    # Logging
    "MatimoLogger", "setup_logger",
    "get_global_matimo_logger", "set_global_matimo_logger",
    # Errors
    "MatimoError", "ErrorCode",
    "create_execution_error", "create_validation_error", "from_http_error",
    "redact_sensitive_text", "sanitize_error_value", "sanitize_error_cause",
    "SanitizedCauseError", "ERROR_REDACTED",
    # Instance
    "Matimo", "MatimoSync", "matimo", "InitOptions", "ReloadResult",
    # Core tools path
    "get_core_tools_path",
    # Re-exported (meta-package parity)
    "ApprovalRoute", "ApproverFn", "ApproverTier", "RoutedApprovalOptions", "RoutingEvent", "RoutingEventType", "create_routed_approval_callback", "resolve_route", "SlackApprovalHandler", "SlackApprovalOptions", "MockSlackClient", "SlackClient", "SlackPostMessage", "RecordedSlackMessage", "SlackActionPayload", "SlackWebClientOptions", "create_slack_web_client", "build_slack_approval_blocks", "SLACK_APPROVE_ACTION", "SLACK_DENY_ACTION", "GovernedMcpClient", "GovernedMcpClientOptions", "McpToolInfo", "McpClientLike", "McpGovernanceEvent", "McpGovernanceEventType", "classify_mcp_tool_risk", "govern_mcp_client",
]
