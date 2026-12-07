"""Execute start tool: start a command in the background, without a shell.

Mirrors: typescript/packages/core/tools/execute_start/execute_start.ts
"""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from matimo.errors import ErrorCode, MatimoError
from matimo.executors.command_line import (
    BATCH_FILE_REFUSED,
    detect_injection,
    is_batch_file,
    split_command,
)
from matimo.executors.function_executor import FunctionToolContext
from matimo.executors.process_registry import (
    DEFAULT_LIFETIME_MS,
    MAX_LIFETIME_MS,
    ProcessOwner,
    start_process,
)
from matimo.policy.file_roots import enforce_file_roots


def _invalid(message: str, reason: str) -> MatimoError:
    return MatimoError(message, ErrorCode.INVALID_PARAMETER, {"reason": reason})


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
    command = str(params.get("command") or "")
    args = params.get("args") or []
    cwd = params.get("cwd")
    timeout = params.get("timeout")
    if timeout is None:
        timeout = DEFAULT_LIFETIME_MS
    start = time.monotonic()

    if not command.strip():
        raise _invalid("Command required", "No command provided")
    if detect_injection(command):
        raise _invalid(
            "Command injection detected",
            "Command contains potentially dangerous shell metacharacters",
        )
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        raise _invalid("Invalid args", "args must be an array of strings")
    if (
        not isinstance(timeout, int | float)
        or timeout != int(timeout)
        or not 1 <= timeout <= MAX_LIFETIME_MS
    ):
        raise _invalid("Invalid timeout", f"timeout must be between 1 and {MAX_LIFETIME_MS} ms")
    argv = [*split_command(command), *args]
    if not argv:
        raise _invalid("Command required", "No command provided")
    if is_batch_file(argv[0]):
        raise MatimoError(
            "Could not start command", ErrorCode.EXECUTION_FAILED, {"reason": BATCH_FILE_REFUSED}
        )

    directory: str | None = None
    if cwd:
        resolved = enforce_file_roots(Path(str(cwd)).expanduser().resolve())
        if not resolved.is_dir():
            raise MatimoError(
                "Directory not found", ErrorCode.FILE_NOT_FOUND, {"directory": str(resolved)}
            )
        directory = str(resolved)

    process_id, pid = start_process(_owner(context), argv, cwd=directory, lifetime_ms=int(timeout))
    return {
        "success": True,
        "processId": process_id,
        "pid": pid,
        "command": command,
        "duration": int((time.monotonic() - start) * 1000),
    }
