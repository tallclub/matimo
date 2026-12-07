"""Paths, limits and safe saving, shared by the document tools.

Mirrors: typescript/packages/documents/tools/shared/files.ts
"""

from __future__ import annotations

import contextlib
import io
import os
import re
import uuid
import zipfile
from pathlib import Path
from typing import Any

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.file_roots import enforce_file_roots

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_UNZIPPED_BYTES = 100 * 1024 * 1024
ENTITIES = {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'"}
CONTROL = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]")


def invalid(message: str, details: dict[str, Any]) -> MatimoError:
    return MatimoError(message, ErrorCode.INVALID_PARAMETER, details)


def resolve_path(value: Any, name: str, extensions: list[str]) -> Path:
    if not isinstance(value, str) or not value:
        raise invalid("Missing required parameter", {"reason": f"{name} is required"})
    if Path(value).suffix.lower() not in extensions:
        raise invalid("Unsupported file type", {name: value, "supported": extensions})
    return enforce_file_roots(Path(value).expanduser().resolve())


def check_not_existing(resolved: Path, overwrite: bool) -> None:
    if not overwrite and resolved.exists():
        raise invalid(
            "File already exists",
            {"filePath": str(resolved), "reason": "set overwrite to replace it"},
        )


def save_file(resolved: Path, data: bytes) -> None:
    """Write beside the target and rename, so a failed save does not leave a broken file."""
    temporary = resolved.with_name(f"{resolved.name}.{uuid.uuid4()}.tmp")
    try:
        resolved.parent.mkdir(parents=True, exist_ok=True)
        with open(temporary, "xb") as handle:
            handle.write(data)
        os.replace(temporary, resolved)
    except OSError as exc:
        # On Linux this fails when a parent is a file. Report the save error, not this one.
        with contextlib.suppress(OSError):
            temporary.unlink(missing_ok=True)
        raise MatimoError(
            "Could not save the file",
            ErrorCode.EXECUTION_FAILED,
            {
                "filePath": str(resolved),
                "reason": f"{exc}. Close the file if another program has it open.",
            },
        ) from exc


def open_archive(resolved: Path, kind: str, main_part: str) -> zipfile.ZipFile:
    """Open a DOCX or PPTX, which are zip archives, after checking its size."""
    if not resolved.is_file():
        raise MatimoError(
            "File not found", ErrorCode.FILE_NOT_FOUND, {"filePath": str(resolved)}
        )
    size = resolved.stat().st_size
    if size > MAX_FILE_BYTES:
        raise invalid("File too large", {"bytes": size, "maxBytes": MAX_FILE_BYTES})
    bad = invalid(f"Not a {kind} file", {"filePath": str(resolved)})
    try:
        archive = zipfile.ZipFile(io.BytesIO(resolved.read_bytes()))
    except zipfile.BadZipFile:
        raise bad from None
    unzipped = sum(item.file_size for item in archive.infolist())
    if unzipped > MAX_UNZIPPED_BYTES:
        raise invalid(
            "File too large",
            {"unzippedBytes": unzipped, "maxBytes": MAX_UNZIPPED_BYTES},
        )
    if main_part not in archive.namelist():
        raise bad
    return archive


def decode_xml(text: str) -> str:
    def replace(match: re.Match[str]) -> str:
        name = match.group(1)
        if name[0] != "#":
            return ENTITIES[name]
        code = int(name[2:], 16) if name[1] == "x" else int(name[1:])
        return chr(code) if code <= 0x10FFFF else match.group(0)

    return re.sub(r"&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);", replace, text)


def encode_xml(text: str) -> str:
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def has_control_characters(text: str) -> bool:
    """True when the text holds a character that XML 1.0 cannot carry."""
    return CONTROL.search(text) is not None
