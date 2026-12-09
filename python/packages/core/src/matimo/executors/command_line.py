"""Command line parsing shared by the execute and execute_start tools.

Mirrors: typescript/packages/core/src/executors/command-line.ts
"""
from __future__ import annotations

import os
import re
import sys

from matimo.errors import ErrorCode, MatimoError

BATCH_FILE_REFUSED = (
    "Windows batch files (.bat, .cmd) cannot be run without a shell, because cmd.exe "
    "would read their arguments as commands"
)

SAFE_VARS = re.compile(r"^\$(HOME|PATH|USER|PWD|SHELL|LANG|TERM)$", re.IGNORECASE)
# Newline / CR / NUL are command separators in sh, never legitimate in one command.
DANGEROUS = re.compile(r"[\r\n\0;&|`<>]|\$\(|\$\{")


def detect_injection(command: str) -> bool:
    if DANGEROUS.search(command):
        return True
    for var in re.findall(r"\$\w+", command):
        if not SAFE_VARS.match(var):
            return True
    return False


def split_command(command: str) -> list[str]:
    """
    Split a command line into argv the way a POSIX shell would for quoting only:
    whitespace separates arguments, single and double quotes group, and a
    backslash escapes the next character (not on Windows, where it is a path
    separator). No expansion, globbing, or operators are interpreted.
    """
    args: list[str] = []
    current: list[str] = []
    in_arg = False
    quote: str | None = None
    backslash_escapes = sys.platform != "win32"

    i = 0
    n = len(command)
    while i < n:
        ch = command[i]
        if quote:
            if ch == quote:
                quote = None
            elif (
                ch == "\\"
                and quote == '"'
                and backslash_escapes
                and command[i + 1 : i + 2] in ('"', "\\")
            ):
                i += 1
                current.append(command[i])
            else:
                current.append(ch)
        elif ch in ('"', "'"):
            quote = ch
            in_arg = True
        elif ch == "\\" and backslash_escapes and i + 1 < n:
            i += 1
            current.append(command[i])
            in_arg = True
        elif ch.isspace():
            if in_arg:
                args.append("".join(current))
                current = []
                in_arg = False
        else:
            current.append(ch)
            in_arg = True
        i += 1

    if quote:
        raise MatimoError(
            "Unterminated quote in command",
            ErrorCode.INVALID_PARAMETER,
            {"reason": "Command has an unmatched quote character"},
        )
    if in_arg:
        args.append("".join(current))
    return args


def command_argv(command: str, args: list[str]) -> list[str]:
    """
    The argv for running `command` with `args`, without a shell.

    `command` is split as above, with one exception: when `args` are given and the whole of
    `command` is the full path of an existing file, it is the program. So an unquoted
    `C:\\Program Files\\nodejs\\node.exe` or `/opt/My Tools/run` is not cut at the space.
    """
    if args and os.path.isabs(command) and os.path.isfile(command):
        return [command, *args]
    return [*split_command(command), *args]


def is_batch_file(program: str) -> bool:
    """
    Windows runs a .bat or .cmd file through cmd.exe, which treats characters such as & in an
    argument as syntax. Node refuses these without a shell; Python does not, so check here.
    """
    if sys.platform != "win32":
        return False
    # Windows ignores trailing dots and spaces in a file name.
    return program.rstrip(" .").lower().endswith((".bat", ".cmd"))
