"""Local PNG and JPEG files placed in documents and slides. Nothing is fetched from the network.

Mirrors: typescript/packages/documents/tools/shared/images.ts
"""

from __future__ import annotations

import contextlib
import io
import re
import zlib
from dataclasses import dataclass
from pathlib import Path

from matimo.errors import ErrorCode, MatimoError
from matimo.policy.file_roots import enforce_file_roots
from PIL import Image

from matimo_documents._files import MAX_FILE_BYTES, fail, invalid

MAX_IMAGES = 50
MAX_PIXELS = 40_000_000
# A scheme of two letters or more, so that a Windows drive letter is not taken for one.
REMOTE = re.compile(r"^[a-z][a-z0-9+.-]+:", re.IGNORECASE)


@dataclass
class Picture:
    data: bytes
    type: str  # "png" or "jpg"
    width: int
    height: int


def is_remote(source: str) -> bool:
    return REMOTE.match(source) is not None


def _resolve(value: Path) -> Path:
    return enforce_file_roots(value.expanduser().resolve())


def _locate(source: str, beside: Path) -> Path:
    """A relative path is looked up from the working folder, then beside the output.

    The working folder is often outside MATIMO_FILE_ROOTS, so a refusal there must not
    stop the second look.
    """
    path = Path(source).expanduser()
    if path.is_absolute():
        return _resolve(path)
    with contextlib.suppress(MatimoError):
        here = _resolve(path)
        if here.exists():
            return here
    return _resolve(beside / path)


def load_image(source: str, beside: Path) -> Picture:
    """Read an image from a local path."""
    if is_remote(source):
        raise invalid(
            "Unsupported image",
            {
                "image": source,
                "reason": f'"{source}" is not a local file. Images are not fetched from the '
                "network; give the path of a PNG or JPEG file.",
            },
        )
    resolved = _locate(source, beside)
    if not resolved.is_file():
        raise fail(
            "Image not found",
            ErrorCode.FILE_NOT_FOUND,
            {
                "image": str(resolved),
                "reason": f"There is no file at {resolved}. Create it first (chart_create "
                "writes .png files) and wait for that call to finish, or fix the path.",
            },
        )
    size = resolved.stat().st_size
    if size > MAX_FILE_BYTES:
        raise invalid(
            "Image too large",
            {
                "image": str(resolved),
                "reason": f"{resolved} takes {size} bytes and the limit is {MAX_FILE_BYTES}.",
            },
        )
    data = resolved.read_bytes()
    unreadable = invalid(
        "Unsupported image",
        {
            "image": str(resolved),
            "reason": f"{resolved} is not a readable PNG or JPEG file. For a chart, call "
            "chart_create with a path ending in .png.",
        },
    )
    try:
        with Image.open(io.BytesIO(data), formats=["PNG", "JPEG"]) as image:
            width, height = image.size
            if width * height > MAX_PIXELS:
                raise invalid(
                    "Image too large",
                    {
                        "image": str(resolved),
                        "reason": f"{resolved} is {width} by {height} pixels. "
                        "Use a smaller picture.",
                    },
                )
            kind = "png" if image.format == "PNG" else "jpg"
            # The TypeScript tool cannot place interlaced PNG files, so neither does this one.
            if kind == "png" and image.info.get("interlace"):
                raise unreadable
            image.load()
    except (OSError, SyntaxError, ValueError, zlib.error, Image.DecompressionBombError):
        raise unreadable from None
    return Picture(data, kind, width, height)


def fit(width: float, height: float, max_width: float, max_height: float) -> tuple[float, float]:
    """The largest size within the box that keeps the shape; small pictures are not enlarged."""
    scale = min(1.0, max_width / width, max_height / height)
    return width * scale, height * scale
