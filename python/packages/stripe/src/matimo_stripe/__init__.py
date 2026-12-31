"""Stripe governed write tools for Matimo — refunds, invoices, subscriptions and customers, each approval-gated."""

from __future__ import annotations

import importlib.resources
from pathlib import Path


def get_tools_path() -> str:
    """Return the absolute path to the bundled stripe tool definitions."""
    try:
        ref = importlib.resources.files("matimo_stripe") / "tools"
        return str(ref)
    except Exception:
        return str(Path(__file__).parent / "tools")


__all__ = ["get_tools_path"]
