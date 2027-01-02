"""Shopify governed write tools for Matimo — products, orders, inventory and discounts, each approval-gated."""

from __future__ import annotations

import importlib.resources
from pathlib import Path


def get_tools_path() -> str:
    """Return the absolute path to the bundled shopify tool definitions."""
    try:
        ref = importlib.resources.files("matimo_shopify") / "tools"
        return str(ref)
    except Exception:
        return str(Path(__file__).parent / "tools")


__all__ = ["get_tools_path"]
