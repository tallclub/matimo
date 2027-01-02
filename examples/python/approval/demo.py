#!/usr/bin/env python3
"""Matimo approval example, real execution, mock billing API.

An agent tries to issue a $1,850 refund to the wrong card. Matimo holds
the write, the approver sees the exact arguments and denies it. A
corrected $42 refund is approved and executes. A routine read passes
with no approval. Every step lands in a hash-chained audit log,
verified at the end.

Run:  pip install matimo==0.6.0 && python demo.py
The billing tools in ./tools are local mocks (no network, no
credentials). Approver decisions are scripted (deny, then approve) for
repeatability; in production this callback is your Slack / dashboard /
CLI prompt.
"""
import asyncio
import json
import os

from matimo import JsonlFileSink, Matimo, PolicyConfig, verify_audit_log

HERE = os.path.dirname(os.path.abspath(__file__))

DECISIONS = iter([False, True])


async def approver(req):
    print(f"[approver] approval requested: {req.tool_name}")
    for key, value in req.params.items():
        print(f"[approver]     {key} = {value!r}")
    decision = next(DECISIONS)
    print(f"[approver] decision: {'APPROVE' if decision else 'DENY'}")
    return decision


async def on_hitl(req):
    print(f"[matimo]   HELD for human approval "
          f"(risk={req.risk_level}): {req.tool_name}")
    return True


async def main():
    for stale in ("ledger.json", "audit.jsonl", "audit.jsonl.anchor.json"):
        path = os.path.join(HERE, stale)
        if os.path.exists(path):
            os.remove(path)

    matimo = await Matimo.init(
        tool_paths=[os.path.join(HERE, "tools")],
        policy_config=PolicyConfig(enable_hitl=True,
                                   allow_function_tools=True),
        on_approval=approver,
        on_hitl=on_hitl,
        audit_sink=JsonlFileSink(os.path.join(HERE, "audit.jsonl")),
        log_level="error",
    )

    print("[agent]    -> issue_refund(order_id='ord_4821', "
          "amount_usd=1850, destination_card='..4242')")
    try:
        await matimo.execute("issue_refund", {
            "order_id": "ord_4821", "amount_usd": 1850,
            "destination_card": "..4242",
        })
        raise AssertionError("denied refund should not have executed")
    except AssertionError:
        raise
    except Exception as exc:
        print(f"[matimo]   BLOCKED: {exc}")
    ledger = os.path.join(HERE, "ledger.json")
    issued = json.load(open(ledger)) if os.path.exists(ledger) else []
    print(f"[billing]  refunds actually issued: {len(issued)}")
    assert len(issued) == 0, "denied write must never execute"

    print("[agent]    -> issue_refund(order_id='ord_4821', "
          "amount_usd=42, destination_card='..1005')")
    result = await matimo.execute("issue_refund", {
        "order_id": "ord_4821", "amount_usd": 42,
        "destination_card": "..1005",
    })
    print(f"[billing]  executed: refund_id={result['refund_id']} "
          f"status={result['status']}")
    assert result["status"] == "issued"
    assert len(json.load(open(ledger))) == 1

    print("[agent]    -> get_order_status(order_id='ord_4821')")
    result = await matimo.execute("get_order_status",
                                  {"order_id": "ord_4821"})
    print(f"[billing]  status={result['status']} "
          f"total_usd={result['total_usd']}")
    assert result["status"] == "delivered"

    check = verify_audit_log(os.path.join(HERE, "audit.jsonl"))
    print(f"[audit]    verify_audit_log -> valid={check.valid}, "
          f"entries={check.entries}")
    assert check.valid and check.entries > 0
    print("[matimo]   Humans on boundaries, not every output.")
    await matimo.close()


if __name__ == "__main__":
    asyncio.run(main())
