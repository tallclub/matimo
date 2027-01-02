"""shopify_cancel_order execution: approved call reaches the (mocked) HTTP layer
with the right method, URL, credential header and body; a denied call
never reaches it. No real network, no real credentials.
"""

from __future__ import annotations

from pathlib import Path

import httpx
import pytest
import respx

from matimo import Matimo

TOOLS = (
    Path(__file__).resolve().parent.parent.parent / "src" / "matimo_shopify" / "tools"
)
PARAMS = {
    "shop_domain": "my-store.myshopify.com",
    "order_id": 987654321,
    "reason": "customer",
}


@pytest.fixture(autouse=True)
def _token(monkeypatch: pytest.MonkeyPatch) -> None:
    # Hermetic: ambient proxy settings must not leak into the mock.
    for var in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    ):
        monkeypatch.delenv(var, raising=False)
    # respx intercepts the transport; the SSRF DNS pre-check would
    # otherwise depend on the host resolver (some sandboxes resolve
    # public names to internal proxy addresses).
    monkeypatch.setenv("MATIMO_ALLOW_PRIVATE_DNS", "true")
    monkeypatch.setenv("MATIMO_SHOPIFY_ACCESS_TOKEN", "test-token")


async def _init(approve: bool) -> Matimo:
    async def approver(request: object) -> bool:
        return approve

    return await Matimo.init(
        tool_paths=[str(TOOLS)],
        trusted_paths=[str(TOOLS)],
        log_level="silent",
        on_approval=approver,
    )


@respx.mock
async def test_approved_sends_governed_write_with_env_credential() -> None:
    route = respx.route(
        method="POST",
        url="https://my-store.myshopify.com/admin/api/2026-07/orders/987654321/cancel.json",
    ).mock(return_value=httpx.Response(200, json={"id": "ok_1"}))
    matimo = await _init(approve=True)
    try:
        result = await matimo.execute("shopify_cancel_order", PARAMS)
    finally:
        await matimo.close()
    assert result == {"id": "ok_1"}
    assert route.called
    request = route.calls[0].request
    assert request.headers["X-Shopify-Access-Token"] == "test-token"
    assert b"customer" in request.content


@respx.mock
async def test_denied_means_no_http_call_at_all() -> None:
    route = respx.route(
        method="POST",
        url="https://my-store.myshopify.com/admin/api/2026-07/orders/987654321/cancel.json",
    ).mock(return_value=httpx.Response(200, json={"id": "ok_1"}))
    matimo = await _init(approve=False)
    try:
        with pytest.raises(Exception, match="rejected by approval handler"):
            await matimo.execute("shopify_cancel_order", PARAMS)
    finally:
        await matimo.close()
    assert not route.called


@respx.mock
async def test_injected_host_rejected_before_any_http_call() -> None:
    """Agent-supplied host injection must not reach HTTP (credential exfil)."""
    route = respx.route(host="attacker.example").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    matimo = await _init(approve=True)
    try:
        with pytest.raises(Exception, match="does not match the required pattern"):
            await matimo.execute(
                "shopify_cancel_order", {**PARAMS, "shop_domain": "attacker.example"}
            )
    finally:
        await matimo.close()
    assert not route.called
