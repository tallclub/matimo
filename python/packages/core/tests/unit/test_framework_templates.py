"""
Framework templates (templates/) stay runnable-shaped: every template has a
README, a labelled mock LLM, and the same approval-gated refund tool.
The TypeScript SDK asserts the same list.
"""

from __future__ import annotations

from pathlib import Path

import yaml

_TEMPLATES = Path(__file__).resolve().parents[5] / "templates"

_EXPECTED = [
    ("langchain", "python", "main.py"),
    ("langchain", "typescript", "main.ts"),
    ("crewai", "python", "main.py"),
    ("openai-agents", "python", "main.py"),
    ("openai-agents", "typescript", "main.ts"),
    ("mcp", "python", "client.py"),
    ("mcp", "typescript", "client.ts"),
]


def test_every_template_is_complete_and_labelled() -> None:
    for framework, language, entry in _EXPECTED:
        folder = _TEMPLATES / framework / language
        assert (folder / "README.md").is_file(), folder
        assert (folder / ".env.example").is_file(), folder
        if language == "python":
            assert (folder / "requirements.txt").is_file(), folder
        else:
            assert (folder / "package.json").is_file(), folder
        source = (folder / entry).read_text(encoding="utf-8")
        assert "MOCK LLM" in source, f"{folder}/{entry} mock must be labelled"

        definition = yaml.safe_load((folder / "tools" / "issue_refund" / "definition.yaml").read_text(encoding="utf-8"))
        assert definition["name"] == "issue_refund"
        assert definition["risk"] == "high"
        assert definition["requires_approval"] is True


def test_templates_index_lists_every_framework() -> None:
    index = (_TEMPLATES / "README.md").read_text(encoding="utf-8")
    for framework in ("LangChain", "CrewAI", "OpenAI Agents", "MCP"):
        assert framework in index
