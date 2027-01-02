"""
Argument validation for tool calls (B3).

Every ``execute()`` call is checked against the tool's declared
``parameters`` schema BEFORE policy, human approval (including MCP
elicitation) or execution, so a malformed call, e.g. a refund with
``amount_usd="lots"`` or a missing required field, is rejected
outright instead of being put in front of an approver or, worse,
executed.

Mirrors: typescript/packages/core/src/core/parameter-validation.ts
Semantics are identical in both SDKs; the shared cases live in
``conformance/validation/parameter-validation.json`` and are loaded by
both test suites:

- Strict types, no coercion: ``"42"`` is not a number, ``1`` is not a
  boolean, ``True`` is not a number. Numbers must be finite
  (NaN/Infinity are rejected).
- ``required=True`` parameters must be present and non-None, unless
  the parameter declares a ``default`` (the default is not applied
  here, that is pre-existing behaviour; validation only).
- Optional parameters may be omitted or explicitly None.
- ``enum``, when declared, is enforced with strict equality
  (``1`` does not match ``True`` and vice versa).
- ``min``/``max``, when declared on a number parameter, are enforced.
- ``array`` items and ``object`` properties are validated recursively,
  including nested ``required``. A tuple is accepted as an array
  (Python-only leniency; JSON callers always send lists).
- Unknown/extra parameters are allowed: auth placeholders are
  injected from credentials/env after validation, and callers may
  pass credential parameters that are not declared in the YAML.
- All violations are collected and reported together, in parameter
  declaration order. Error details name the field, the expected and
  received *types*, never the received value, which may be a secret.
"""

from __future__ import annotations

import json
import math
from typing import Any

from matimo.core.models import Parameter, ParameterType, ToolDefinition
from matimo.errors import ErrorCode, MatimoError


def _received_type_of(value: Any) -> str:  # noqa: ANN401
    """Name of a value's type in schema terms, for error reporting."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, str):
        return "string"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, (list, tuple)):
        return "array"
    if isinstance(value, dict):
        return "object"
    return type(value).__name__


def _type_matches(param_type: ParameterType, value: Any) -> bool:  # noqa: ANN401
    if param_type is ParameterType.STRING:
        return isinstance(value, str)
    if param_type is ParameterType.NUMBER:
        return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    if param_type is ParameterType.BOOLEAN:
        return isinstance(value, bool)
    if param_type is ParameterType.ARRAY:
        return isinstance(value, (list, tuple))
    # ParameterType.OBJECT
    return isinstance(value, dict)


def _format_number(value: float) -> str:
    """Format like JS String(number): integral floats without '.0'."""
    if float(value).is_integer():
        return str(int(value))
    return repr(float(value))


def _enum_matches(value: Any, candidates: list[Any]) -> bool:  # noqa: ANN401
    for candidate in candidates:
        # 1 and 1.0 are the same number (as in JS); True is not 1.
        if (
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and isinstance(candidate, (int, float))
            and not isinstance(candidate, bool)
        ):
            if value == candidate:
                return True
        elif type(value) is type(candidate) and value == candidate:
            return True
    return False


def _validate_value(
    field: str,
    schema: Parameter,
    value: Any,  # noqa: ANN401
    errors: list[dict[str, Any]],
) -> None:
    if not _type_matches(schema.type, value):
        errors.append(
            {
                "field": field,
                "code": "invalid_type",
                "message": (f"expected {schema.type.value}, received {_received_type_of(value)}"),
                "expectedType": schema.type.value,
                "receivedType": _received_type_of(value),
            }
        )
        return

    if schema.enum and not _enum_matches(value, schema.enum):
        expected = ", ".join(json.dumps(v) for v in schema.enum)
        errors.append(
            {
                "field": field,
                "code": "invalid_enum",
                "message": f"expected one of {expected}",
                "expectedType": schema.type.value,
                "receivedType": _received_type_of(value),
            }
        )
        return

    if schema.type is ParameterType.NUMBER:
        if schema.min is not None and value < schema.min:
            errors.append(
                {
                    "field": field,
                    "code": "out_of_range",
                    "message": (f"expected number >= {_format_number(schema.min)}, received {_format_number(value)}"),
                    "expectedType": schema.type.value,
                    "receivedType": "number",
                }
            )
        if schema.max is not None and value > schema.max:
            errors.append(
                {
                    "field": field,
                    "code": "out_of_range",
                    "message": (f"expected number <= {_format_number(schema.max)}, received {_format_number(value)}"),
                    "expectedType": schema.type.value,
                    "receivedType": "number",
                }
            )

    if schema.type is ParameterType.ARRAY and schema.items is not None:
        for index, item in enumerate(value):
            if item is None:
                if schema.items.required is True:
                    errors.append(
                        {
                            "field": f"{field}[{index}]",
                            "code": "missing_required",
                            "message": "missing required parameter",
                            "expectedType": schema.items.type.value,
                        }
                    )
                continue
            _validate_value(f"{field}[{index}]", schema.items, item, errors)

    if schema.type is ParameterType.OBJECT and schema.properties is not None:
        _validate_parameter_map(schema.properties, value, f"{field}.", errors)


def _validate_parameter_map(
    parameters: dict[str, Parameter],
    params: dict[str, Any],
    prefix: str,
    errors: list[dict[str, Any]],
) -> None:
    for name, schema in parameters.items():
        field = f"{prefix}{name}"
        value = params.get(name)
        if value is None:
            has_default = "default" in schema.model_fields_set
            if schema.required is True and not has_default:
                errors.append(
                    {
                        "field": field,
                        "code": "missing_required",
                        "message": "missing required parameter",
                        "expectedType": schema.type.value,
                    }
                )
            continue
        _validate_value(field, schema, value, errors)


def validate_tool_parameters(
    tool: ToolDefinition,
    params: Any,  # noqa: ANN401
) -> list[dict[str, Any]]:
    """
    Validate ``params`` against a tool's declared parameters.
    Returns every violation found (empty list = valid). Never raises.
    """
    if not isinstance(params, dict):
        return [
            {
                "field": "(root)",
                "code": "invalid_params",
                "message": f"expected object, received {_received_type_of(params)}",
                "expectedType": "object",
                "receivedType": _received_type_of(params),
            }
        ]
    errors: list[dict[str, Any]] = []
    _validate_parameter_map(tool.parameters or {}, params, "", errors)
    any_of = tool.require_any_of or []
    if any_of and all(params.get(name) is None for name in any_of):
        errors.append(
            {
                "field": "|".join(any_of),
                "code": "missing_required",
                "message": f"at least one of {', '.join(any_of)} is required",
            }
        )
    return errors


def assert_valid_tool_parameters(tool: ToolDefinition, params: Any) -> None:  # noqa: ANN401
    """
    Validate ``params`` and raise a ``VALIDATION_FAILED`` MatimoError
    listing every violation. Called at the top of ``Matimo.execute()``,
    before policy/approval/execution.
    """
    errors = validate_tool_parameters(tool, params)
    if not errors:
        return
    summary = "; ".join(f"{e['field']}: {e['message']}" for e in errors)
    raise MatimoError(
        f"Invalid parameters for tool '{tool.name}': {summary}",
        ErrorCode.VALIDATION_FAILED,
        {"tool_name": tool.name, "errors": errors},
    )
