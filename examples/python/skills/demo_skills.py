#!/usr/bin/env python3
"""Matimo skills example — SKILL.md playbooks agents discover by meaning.

Matimo OSS ships 7 bundled skills (Agent Skills spec) and semantic
search over them. Creating a new skill is approval-gated like any
consequential write; after reload the next agent finds it by search
and loads its content into context.

Run:  pip install matimo==0.5.0 && python demo_skills.py
Human approval answer is scripted; in production the callback is
your Slack / dashboard / CLI prompt.
"""
import asyncio
import os
import shutil

from matimo import Matimo, PolicyConfig, get_core_tools_path

HERE = os.path.dirname(os.path.abspath(__file__))

SKILL = """---
name: refund-playbook
description: How support agents must handle refund requests, limits and escalation
---

# Refund Playbook

## Limits
- Refunds up to $50: agent may issue after approval.
- Refunds above $50: escalate to a human lead.

## Escalation
Never refund to a different card than the original payment method.
"""


async def approver(req):
    print(f"[human]    approval asked: {req.tool_name} -> APPROVE")
    return True


async def on_hitl(req):
    print(f"[matimo]   HELD for human approval: {req.tool_name}")
    return True


async def main():
    skills_dir = os.path.join(HERE, "my-skills")
    shutil.rmtree(skills_dir, ignore_errors=True)
    os.makedirs(skills_dir)

    matimo = await Matimo.init(
        tool_paths=[get_core_tools_path()],
        skill_paths=[skills_dir],
        policy_config=PolicyConfig(enable_hitl=True,
                                   allow_function_tools=True),
        on_approval=approver, on_hitl=on_hitl,
        default_skill_write_dir=skills_dir, log_level="error",
    )

    names = [s.name for s in matimo.list_skills()]
    print(f"[skill]    bundled skills loaded: {len(names)}")
    print(f"[skill]    {', '.join(names)}")
    assert len(names) == 7

    print('[agent]    search: "create a tool safely, human approval"')
    result = await matimo.execute("matimo_search_skills", {
        "query": "create a new tool safely with human approval",
        "limit": 2})
    for i, hit in enumerate(result["results"], 1):
        print(f"[skill]    {i}. {hit['name']} "
              f"score={hit['relevanceScore']:.2f}")
    assert result["results"]

    print("[agent]    matimo_create_skill(name='refund-playbook')")
    await matimo.execute("matimo_create_skill", {
        "name": "refund-playbook", "content": SKILL,
        "target_dir": skills_dir})
    print("[skill]    created my-skills/refund-playbook/SKILL.md")
    reloaded = await matimo.reload_skills()
    print(f"[skill]    reload_skills -> loaded={reloaded['loaded']} "
          f"({len(matimo.list_skills())} total)")
    assert len(matimo.list_skills()) == 8

    print('[agent]    search: "refund limits escalation"')
    result = await matimo.execute("matimo_search_skills", {
        "query": "refund limits escalation", "limit": 2})
    hit = result["results"][0]
    print(f"[skill]    1. {hit['name']} "
          f"score={hit['relevanceScore']:.2f}")
    assert hit["name"] == "refund-playbook"
    content = matimo.get_skill_content("refund-playbook")
    line = next(l for l in content.splitlines() if "above $50" in l)
    print(f'[agent]    loaded: "{line.strip("- ")}"')
    print("[matimo]   Governed skills, not just governed tools.")
    await matimo.close()


if __name__ == "__main__":
    asyncio.run(main())
