"""Matimo spreadsheet provider: read and write local .xlsx workbooks."""

__version__ = "0.5.0"


def get_tools_path() -> str:
    """Return path to tools directory for Matimo discovery."""
    from pathlib import Path

    return str(Path(__file__).parent / "tools")
