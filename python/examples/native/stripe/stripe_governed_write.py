"""Stripe governed write — approval gate demo (no credentials needed).

Every matimo-stripe tool declares requires_approval: true, so the
call below is held for on_approval. This example's scripted approver
denies it, proving the write never reaches Stripe — which is why it
runs without MATIMO_STRIPE_API_KEY set. Wire a human approver and set MATIMO_STRIPE_API_KEY
to run it for real.

Run: python examples/native/stripe/stripe_governed_write.py
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from matimo import Matimo

TOOLS_DIR = (
    Path(__file__).resolve().parents[3]
    / "packages"
    / "stripe"
    / "src"
    / "matimo_stripe"
    / "tools"
)


async def main() -> None:
    async def scripted_approver(request) -> bool:
        # Scripted approver for the example — ask a human in real code.
        print("Approval asked:", request.tool_name, request.params)
        return False

    matimo = await Matimo.init(
        tool_paths=[str(TOOLS_DIR)],
        trusted_paths=[str(TOOLS_DIR)],
        log_level="silent",
        on_approval=scripted_approver,
    )
    try:
        await matimo.execute(
            "stripe_create_refund", {"charge": "ch_123", "amount": 185000}
        )
        print("EXECUTED (unexpected without approval)")
    except Exception:
        print("Denied before any Stripe API call — governance works.")
    finally:
        await matimo.close()


if __name__ == "__main__":
    asyncio.run(main())
