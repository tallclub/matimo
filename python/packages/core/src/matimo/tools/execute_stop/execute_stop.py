"""Execute stop tool: stop a background command and anything it started.

Mirrors: typescript/packages/core/tools/execute_stop/execute_stop.ts
"""
from __future__ import annotations

import asyncio
from typing import Any

from matimo.errors import ErrorCode, MatimoError
from matimo.executors.function_executor import FunctionToolContext
from matimo.executors.process_registry import ProcessOwner, stop_process


def _owner(context: FunctionToolContext | None) -> ProcessOwner:
    """Who may see the process: this instance, and this agent when the call names one."""
    policy = context.policy_context if context else None
    return ProcessOwner(
        (context.instance_id if context else None) or "",
        (policy.agent_id if policy else None) or None,
    )


async def run(
    params: dict[str, Any], context: FunctionToolContext | None = None
) -> dict[str, Any]:
    process_id = params.get("processId")
    if not process_id:
        raise MatimoError(
            "Missing required parameter",
            ErrorCode.INVALID_PARAMETER,
            {"reason": "processId is required"},
        )
    result = await asyncio.to_thread(stop_process, _owner(context), str(process_id))
    return {"success": True, **result}
