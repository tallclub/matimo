#!/usr/bin/env python3
"""Matimo meta-tools example — an agent creates a tool, a human governs it.

The agent proposes github_user_lookup, validates it, creates it as a
draft. Drafts cannot run. The creator cannot approve its own tool. A
different human admin approves (HMAC-signed manifest), and only then
does the tool execute — still approval-gated on every call.

Run:  pip install matimo==0.5.0 && python demo_meta_tools.py
The created tool calls the real public GitHub API (read-only GET), so
this example needs network access. Human approval answers are
scripted; in production the callback is your Slack / dashboard / CLI
prompt.
"""
import asyncio
import os
import shutil

# Some proxied networks make public hosts look internal to Matimo's
# SSRF guard; the documented escape hatch is only needed there, not on
# a normal network.
if os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY"):
    os.environ.setdefault("MATIMO_ALLOW_PRIVATE_DNS", "true")
    for key in ("NO_PROXY", "no_proxy"):
        if os.environ.get(key):
            os.environ[key] = ",".join(
                p for p in os.environ[key].split(",") if "::" not in p)

from matimo import Matimo, PolicyConfig, get_core_tools_path  # noqa: E402
from matimo.core.models import PolicyContext  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))

TOOL_YAML = """name: github_user_lookup
version: "1.0.0"
description: Look up a GitHub user's public profile
parameters:
  username:
    type: string
    required: true
    description: GitHub username
execution:
  type: http
  method: GET
  url: "https://api.github.com/users/{username}"
"""


async def approver(req):
    print(f"[human]    approval asked: {req.tool_name} -> APPROVE")
    return True


async def on_hitl(req):
    print(f"[matimo]   HELD for human approval: {req.tool_name}")
    return True


async def main():
    user_tools = os.path.join(HERE, "user-tools")
    shutil.rmtree(user_tools, ignore_errors=True)
    os.makedirs(user_tools)
    for stale in ("approval-manifest.json", ".matimo-approvals.json"):
        path = os.path.join(HERE, stale)
        if os.path.exists(path):
            os.remove(path)

    matimo = await Matimo.init(
        tool_paths=[get_core_tools_path(), user_tools],
        untrusted_paths=[user_tools],
        policy_config=PolicyConfig(enable_hitl=True,
                                   allow_function_tools=True),
        on_approval=approver, on_hitl=on_hitl,
        approval_dir=HERE, log_level="error",
    )
    agent = PolicyContext(agent_id="agent-7", roles=["agent"])
    admin = PolicyContext(agent_id="human-admin", roles=["admin"])

    print("[agent]    No GitHub lookup tool. I'll propose one.")
    result = await matimo.execute(
        "matimo_validate_tool", {"yaml_content": TOOL_YAML}, context=agent)
    print(f"[meta]     matimo_validate_tool -> valid={result['valid']} "
          f"risk={result['riskLevel'].value}")
    assert result["valid"]

    result = await matimo.execute("matimo_create_tool", {
        "name": "github_user_lookup", "yaml_content": TOOL_YAML,
        "target_dir": user_tools, "proposed_by": "agent-7"}, context=agent)
    print(f"[meta]     created: status={result['status']} "
          f"approvalState={result['approvalState']}")
    await matimo.reload()
    print("[agent]    -> github_user_lookup(username='octocat')")
    try:
        await matimo.execute("github_user_lookup",
                             {"username": "octocat"}, context=agent)
        raise AssertionError("draft tool should not have executed")
    except AssertionError:
        raise
    except Exception as exc:
        print(f"[matimo]   BLOCKED: {str(exc).split(': ', 1)[-1]}")

    result = await matimo.execute("matimo_approve_tool", {
        "name": "github_user_lookup", "tool_dir": user_tools},
        context=PolicyContext(agent_id="agent-7", roles=["admin"]))
    print(f"[meta]     self-approval refused: {result['message']}")
    assert not result.get("approved", True) or "refus" in \
        result["message"].lower() or "creator" in result["message"].lower()

    result = await matimo.execute("matimo_approve_tool", {
        "name": "github_user_lookup", "tool_dir": user_tools},
        context=admin)
    print(f"[meta]     approved, HMAC manifest hash="
          f"{result['hash'][:12]}...")
    await matimo.reload()

    print("[agent]    -> github_user_lookup(username='octocat')")
    result = await matimo.execute("github_user_lookup",
                                  {"username": "octocat"}, context=agent)
    print(f"[agent]    login={result['login']} "
          f"public_repos={result['public_repos']}")
    assert result["login"] == "octocat"
    print("[matimo]   Agent-created tools, human-governed.")
    await matimo.close()


if __name__ == "__main__":
    asyncio.run(main())
