"""
Matimo Python SDK — Public API
================================

Write tools once in YAML, use them everywhere.

Quick start:
    from matimo import Matimo

    matimo = await Matimo.init('./tools')
    result = await matimo.execute('my_tool', {'param': 'value'})

LangChain integration:
    from matimo import Matimo, convert_tools_to_langchain
    matimo = await Matimo.init('./tools')
    tools = convert_tools_to_langchain(matimo.list_tools(), matimo)

CrewAI integration:
    from matimo import Matimo, convert_tools_to_crewai
    matimo = await Matimo.init('./tools')
    tools = convert_tools_to_crewai(matimo.list_tools(), matimo)
"""
from __future__ import annotations

import importlib.resources
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from matimo.instance import Matimo

# Approval
from matimo.approval.async_approval import (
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
from matimo.approval.channels import (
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
from matimo.approval.handler import (
    ApprovalCallback,
    ApprovalDecision,
    ApprovalHandler,
    ApprovalRequest,
    definition_requires_approval,
    get_global_approval_handler,
    is_waiver_strict_mode,
    set_global_approval_handler,
)
from matimo.approval.routing import (
    ApprovalRoute,
    ApproverFn,
    ApproverTier,
    RoutedApprovalOptions,
    RoutingEvent,
    RoutingEventType,
    create_routed_approval_callback,
    resolve_route,
)
from matimo.approval.slack_approval import (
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

# Auth
from matimo.auth.injection import extract_parameter_placeholders, inject_auth_parameters
from matimo.auth.oauth2_config import (
    AuthorizationOptions,
    OAuth2Config,
    OAuth2Token,
    TokenResponse,
)
from matimo.auth.oauth2_handler import OAuth2Handler
from matimo.auth.oauth2_provider_loader import OAuth2ProviderLoader

# Core loading + registry
from matimo.core.loader import ToolLoader

# Core models
from matimo.core.models import (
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
from matimo.core.parameter_validation import (
    assert_valid_tool_parameters,
    validate_tool_parameters,
)
from matimo.core.registry import ToolRegistry

# Skills
from matimo.core.skill_content_parser import (
    ParsedSkillContent,
    extract_skill_content,
    list_skill_sections,
    parse_skill_sections,
)
from matimo.core.skill_loader import SkillLoader, extract_skill_metadata, parse_skill_content
from matimo.core.skill_registry import SemanticSearchResult, SkillRegistry
from matimo.core.tfidf_embedding import (
    EmbeddingProvider,
    TfIdfEmbeddingProvider,
    cosine_similarity,
)

# Decorators
from matimo.decorators import (
    get_global_matimo_instance,
    set_global_matimo_instance,
    tool,
)

# Encodings
from matimo.encodings.parameter_encoding import apply_parameter_encodings

# Errors
from matimo.errors import (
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
from matimo.executors.command_executor import CommandExecutor
from matimo.executors.function_executor import FunctionExecutor, FunctionToolContext
from matimo.executors.http_executor import HttpExecutor

# Main entry point + sync API
from matimo.instance import InitOptions, Matimo, ReloadResult, matimo

# Logging
from matimo.logging import (
    MatimoLogger,
    get_global_matimo_logger,
    set_global_matimo_logger,
    setup_logger,
)
from matimo.mcp.client_governance import (
    GovernedMcpClient,
    GovernedMcpClientOptions,
    McpClientLike,
    McpGovernanceEvent,
    McpGovernanceEventType,
    McpToolInfo,
    classify_mcp_tool_risk,
    govern_mcp_client,
)

# MCP
from matimo.mcp.secrets import (
    AwsSecretsManagerResolver,
    DotenvSecretResolver,
    EnvSecretResolver,
    SecretResolverChain,
    VaultSecretResolver,
    create_resolver_chain,
)
from matimo.mcp.server import MCPServer, MCPServerOptions, create_mcp_server
from matimo.mcp.tool_converter import convert_parameters_to_mcp_schema

# Policy
from matimo.policy.approval_manifest import (
    MIN_APPROVAL_SECRET_LENGTH,
    ApprovalManifest,
    ApprovalRecord,
    approval_secret_problem,
    timing_safe_equal_strings,
)
from matimo.policy.audit_sink import (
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
from matimo.policy.budgets import BudgetDecision, BudgetGuard, KillSwitch
from matimo.policy.content_validator import ContentViolation, validate_tool_content
from matimo.policy.default_policy import DefaultPolicyEngine, PolicyEngine, get_tier_for_tool
from matimo.policy.delegation import (
    DelegatedAgent,
    DelegationGrant,
    attenuation_problems,
    resolve_delegation,
    risk_rank,
    tool_pattern_is_subset,
    tool_pattern_matches,
)
from matimo.policy.denial import (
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
from matimo.policy.evidence import (
    EVIDENCE_FORMAT,
    EvidenceBundleVerification,
    build_evidence_bundle,
    evidence_to_csv,
    export_evidence_bundle,
    read_audit_log,
    verify_evidence_bundle,
)
from matimo.policy.idempotency import IdempotencyStore, idempotency_principal, params_fingerprint
from matimo.policy.integrity_tracker import IntegrityAction, ToolIntegrityTracker
from matimo.policy.otel import OtelAuditSink, OtelSpanData, event_to_span
from matimo.policy.packs import (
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
from matimo.policy.policy_loader import load_policy_from_file
from matimo.policy.preflight import (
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
from matimo.policy.preview import (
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
from matimo.policy.risk_classifier import (
    classify_execution_risk,
    classify_risk,
    meets_risk_threshold,
)
from matimo.policy.shadow import (
    ShadowDecisionKind,
    ShadowGate,
    assert_enforcement_mode,
    classify_shadow_decision,
)
from matimo.policy.simulator import (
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
from matimo.policy.types import (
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
from matimo.sync import MatimoSync

__version__ = "0.6.0"


def get_core_tools_path() -> str:
    """Return the absolute path to the bundled core tool definitions.

    Used as a ``matimo.providers`` entry point so that core meta-tools
    (execute, read, edit, search, web, calculator, matimo_create_tool, …)
    are auto-discovered by :meth:`matimo.Matimo.init` when
    ``auto_discover=True``.
    """
    try:
        ref = importlib.resources.files("matimo") / "tools"
        return str(ref)
    except Exception:
        return str(Path(__file__).parent / "tools")

# ---------------------------------------------------------------------------
# Integrations (lazy — raise ImportError with hint on missing optional dep)
# ---------------------------------------------------------------------------


def convert_tools_to_langchain(
    tools: list[Any],
    matimo_instance: Matimo,
    credentials: dict[str, str] | None = None,
) -> list[Any]:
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
    tools: list[Any],
    matimo_instance: Matimo,
    credentials: dict[str, str] | None = None,
) -> list[Any]:
    """Convert Matimo tools to CrewAI BaseTool list. Requires crewai."""
    from matimo.integrations.crewai import convert_tools_to_crewai as _inner
    return _inner(tools, matimo_instance, credentials)


def convert_tools_to_agno(
    tools: list[Any],
    matimo_instance: Matimo,
    credentials: dict[str, str] | None = None,
    **kwargs: Any,  # noqa: ANN401
) -> list[Any]:
    """Convert Matimo tools to Agno Function list. Requires agno.

    Extra keyword arguments (context, confirm_risk_levels) are forwarded to
    matimo.integrations.agno.convert_tools_to_agno.
    """
    from matimo.integrations.agno import convert_tools_to_agno as _inner
    return _inner(tools, matimo_instance, credentials, **kwargs)


def MatimoTools(  # noqa: N802
    matimo_instance: Matimo,
    tools: list[Any] | None = None,
    **kwargs: Any,  # noqa: ANN401
) -> Any:  # noqa: ANN401
    """Build an Agno Toolkit exposing governed Matimo tools. Requires agno.

    Named in CapWords to match Agno's <Name>Tools toolkit convention. Returns Any
    because Toolkit comes from an optional dependency (agno). Extra keyword
    arguments are forwarded to matimo.integrations.agno.MatimoTools.
    """
    from matimo.integrations.agno import MatimoTools as _inner
    return _inner(matimo_instance, tools, **kwargs)


# ---------------------------------------------------------------------------
# Decorators
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Main entry point
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Synchronous API
# ---------------------------------------------------------------------------

__all__ = [
    # Core models
    "ToolDefinition", "Parameter", "ParameterType", "AuthConfig", "AuthType",
    "HttpExecution", "CommandExecution", "FunctionExecution",
    "OutputSchema", "RateLimitConfig", "ToolExample",
    "ParameterEncoding", "ParameterEncodingConfig", "ParameterEncodingType",
    "ToolStatus",
    "ExecutionResult", "ExecuteOptions", "PolicyContext",
    "ValidationError", "ValidationResult",
    "ParsedSkill", "SkillFrontmatter", "ProviderDefinition",
    "SkillDefinition", "SkillSummary", "SkillSection", "SkillContentOptions",
    "SearchSkillsOptions", "BundledResources",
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
    "ApprovalRoute", "ApproverFn", "ApproverTier", "RoutedApprovalOptions",
    "RoutingEvent", "RoutingEventType",
    "create_routed_approval_callback", "resolve_route",
    "SlackApprovalHandler", "SlackApprovalOptions", "MockSlackClient",
    "SlackClient", "SlackPostMessage", "RecordedSlackMessage",
    "SlackActionPayload", "SlackWebClientOptions",
    "create_slack_web_client", "build_slack_approval_blocks",
    "SLACK_APPROVE_ACTION", "SLACK_DENY_ACTION",
    "ApprovalChannelRequest", "EmailApprovalChannel", "TeamsApprovalChannel",
    "TelegramApprovalChannel", "MobilePushApprovalChannel",
    "MultiChannelApprovalChannel", "create_approval_callback",
    "parse_approval_decision", "redact_params",
    # Encodings
    "apply_parameter_encodings",
    # Policy
    "PolicyEngine", "DefaultPolicyEngine", "PolicyConfig",
    "PolicyDecision", "PolicyAllowed", "PolicyDenied", "PolicyPendingApproval",
    "RiskLevel", "PolicyTier",
    "MatimoEvent", "MatimoEventHandler", "GovernanceMode", "EnforcementMode",
    "ShadowDecisionKind", "ShadowGate", "classify_shadow_decision",
    "assert_enforcement_mode", "HITLCallback", "HITLRequest",
    "ContentViolation", "validate_tool_content",
    "validate_tool_parameters", "assert_valid_tool_parameters",
    "classify_risk", "classify_execution_risk", "meets_risk_threshold", "get_tier_for_tool",
    "ToolIntegrityTracker", "IntegrityAction",
    "ApprovalManifest", "ApprovalRecord", "approval_secret_problem",
    "timing_safe_equal_strings", "MIN_APPROVAL_SECRET_LENGTH",
    "AuditSink", "JsonlFileSink", "AuditLogVerification", "verify_audit_log",
    "AuditAnchor", "AuditAnchorStore", "FileAuditAnchorStore",
    "create_audit_anchor", "default_audit_anchor_path",
    "redact_secrets", "hash_audit_entry", "AUDIT_GENESIS_HASH",
    "AUDIT_ANCHOR_SECRET_ENV",
    "PreviewDeclaration", "UndoDeclaration", "DiffPreview", "PreviewChange",
    "ChangeKind", "ExecutionReceipt", "build_preview", "normalize_change",
    "render_template", "resolve_undo_params", "validate_preview_undo",
    "EVIDENCE_FORMAT", "EvidenceBundleVerification", "build_evidence_bundle",
    "evidence_to_csv", "export_evidence_bundle", "read_audit_log",
    "verify_evidence_bundle", "OtelAuditSink", "OtelSpanData", "event_to_span",
    "DelegatedAgent", "DelegationGrant", "resolve_delegation",
    "attenuation_problems", "tool_pattern_matches", "tool_pattern_is_subset",
    "risk_rank", "IdempotencyStore", "params_fingerprint", "idempotency_principal",
    "load_policy_from_file",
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
    "build_denial", "denial_details", "denial_code_for_policy_reason",
    "default_safe_alternative", "get_denial", "is_denial", "DENIAL_CODES",
    "DenialCode", "DenialInput", "SafeAlternative", "StructuredDenial",
    "BudgetGuard", "BudgetDecision", "KillSwitch",
    # MCP
    "MCPServer", "MCPServerOptions", "create_mcp_server",
    "GovernedMcpClient", "GovernedMcpClientOptions", "McpToolInfo",
    "McpClientLike", "McpGovernanceEvent", "McpGovernanceEventType",
    "classify_mcp_tool_risk", "govern_mcp_client",
    "convert_parameters_to_mcp_schema",
    "EnvSecretResolver", "DotenvSecretResolver",
    "VaultSecretResolver", "AwsSecretsManagerResolver",
    "SecretResolverChain", "create_resolver_chain",
    # Integrations
    "convert_tools_to_langchain",
    "get_skills_metadata",
    "build_relevant_skill_prompt",
    "convert_tools_to_crewai",
    "convert_tools_to_agno",
    "MatimoTools",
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
    # Core tools path (entry point)
    "get_core_tools_path",
]
