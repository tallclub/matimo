"""Unit tests for HttpExecutor (uses respx to mock httpx)."""
from __future__ import annotations

import os

import httpx
import pytest
import respx

from matimo.core.models import (
    AuthConfig,
    AuthType,
    CommandExecution,
    HttpExecution,
    Parameter,
    ParameterEncodingConfig,
    ParameterType,
    ToolDefinition,
)
from matimo.errors import ErrorCode, MatimoError
from matimo.executors.http_executor import HttpExecutor

pytestmark = pytest.mark.asyncio



def _make_http_tool(
    name: str = "test_tool",
    method: str = "GET",
    url: str = "https://api.example.com/test",
    headers: dict | None = None,
    body: dict | None = None,
    query_params: dict | None = None,
    params: dict | None = None,
) -> ToolDefinition:
    return ToolDefinition(
        name=name,
        description="test",
        parameters=params or {},
        execution=HttpExecution(
            type="http",
            method=method,
            url=url,
            headers=headers or {},
            body=body,
            query_params=query_params or {},
        ),
    )


@pytest.fixture()
def executor() -> HttpExecutor:
    return HttpExecutor()


class TestHttpExecutorGetRequests:
    @respx.mock
    async def test_simple_get_success(self, executor: HttpExecutor) -> None:
        respx.get("https://api.example.com/test").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool()
        result = await executor.execute(tool, {})
        assert result["ok"] is True

    @respx.mock
    async def test_url_template_substitution(self, executor: HttpExecutor) -> None:
        route = respx.get("https://api.example.com/users/42").mock(
            return_value=httpx.Response(200, json={"id": 42})
        )
        tool = _make_http_tool(
            url="https://api.example.com/users/{user_id}",
            params={"user_id": Parameter(type=ParameterType.STRING, description="ID", required=True)},
        )
        result = await executor.execute(tool, {"user_id": "42"})
        assert result["id"] == 42
        assert route.called

    @respx.mock
    async def test_header_template_substitution(self, executor: HttpExecutor) -> None:
        def check_auth(request: httpx.Request) -> httpx.Response:
            assert request.headers["Authorization"] == "Bearer my_token"
            return httpx.Response(200, json={"authenticated": True})

        respx.get("https://api.example.com/test").mock(side_effect=check_auth)
        tool = _make_http_tool(
            headers={"Authorization": "Bearer {token}"},
            params={"token": Parameter(type=ParameterType.STRING, description="token", required=True)},
        )
        result = await executor.execute(tool, {"token": "my_token"})
        assert result["authenticated"] is True


class TestHttpExecutorPostRequests:
    @respx.mock
    async def test_post_with_body(self, executor: HttpExecutor) -> None:
        def check_body(request: httpx.Request) -> httpx.Response:
            import json
            body = json.loads(request.content)
            assert body["channel"] == "#general"
            assert body["text"] == "Hello"
            return httpx.Response(200, json={"ok": True})

        respx.post("https://slack.com/api/chat.postMessage").mock(side_effect=check_body)
        tool = _make_http_tool(
            method="POST",
            url="https://slack.com/api/chat.postMessage",
            headers={"Content-Type": "application/json"},
            body={"channel": "{channel}", "text": "{text}"},
            params={
                "channel": Parameter(type=ParameterType.STRING, description="ch", required=True),
                "text": Parameter(type=ParameterType.STRING, description="txt", required=True),
            },
        )
        result = await executor.execute(tool, {"channel": "#general", "text": "Hello"})
        assert result["ok"] is True

    @respx.mock
    async def test_form_encoded_body(self, executor: HttpExecutor) -> None:
        def check_form(request: httpx.Request) -> httpx.Response:
            assert b"channel=%23general" in request.content
            return httpx.Response(200, json={"ok": True})

        respx.post("https://api.example.com/form").mock(side_effect=check_form)
        tool = _make_http_tool(
            method="POST",
            url="https://api.example.com/form",
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            body={"channel": "{channel}"},
            params={"channel": Parameter(type=ParameterType.STRING, description="ch", required=True)},
        )
        await executor.execute(tool, {"channel": "#general"})


class TestHttpExecutorErrors:
    @respx.mock
    async def test_4xx_raises_matimo_error(self, executor: HttpExecutor) -> None:
        respx.get("https://api.example.com/test").mock(
            return_value=httpx.Response(404, json={"error": "not found"})
        )
        tool = _make_http_tool()
        with pytest.raises(MatimoError) as exc:
            await executor.execute(tool, {})
        assert exc.value.code == ErrorCode.EXECUTION_FAILED

    @respx.mock
    async def test_5xx_raises_matimo_error(self, executor: HttpExecutor) -> None:
        respx.get("https://api.example.com/test").mock(
            return_value=httpx.Response(500, text="Internal Server Error")
        )
        tool = _make_http_tool()
        with pytest.raises(MatimoError) as exc:
            await executor.execute(tool, {})
        assert exc.value.code == ErrorCode.EXECUTION_FAILED

    @respx.mock
    async def test_network_error_raises_matimo_error(self, executor: HttpExecutor) -> None:
        respx.get("https://api.example.com/test").mock(side_effect=httpx.ConnectError("Connection refused"))
        tool = _make_http_tool()
        with pytest.raises(MatimoError) as exc:
            await executor.execute(tool, {})
        assert exc.value.code in (ErrorCode.EXECUTION_FAILED, ErrorCode.NETWORK_ERROR)

    @respx.mock
    async def test_non_json_response_returns_text(self, executor: HttpExecutor) -> None:
        respx.get("https://api.example.com/test").mock(
            return_value=httpx.Response(200, text="OK")
        )
        tool = _make_http_tool()
        result = await executor.execute(tool, {})
        # Should return raw text if JSON parsing fails
        assert result == "OK" or isinstance(result, str)

    @respx.mock
    async def test_declared_content_length_over_limit_raises_network_error(
        self, executor: HttpExecutor
    ) -> None:
        """A Content-Length header alone announcing an oversized body aborts before download."""
        from matimo.executors.http_executor import HTTP_MAX_CONTENT_LENGTH_BYTES

        respx.get("https://api.example.com/test").mock(
            return_value=httpx.Response(
                200,
                headers={"content-length": str(HTTP_MAX_CONTENT_LENGTH_BYTES + 1)},
                text="ignored",
            )
        )
        tool = _make_http_tool()
        with pytest.raises(MatimoError) as exc:
            await executor.execute(tool, {})
        assert exc.value.code == ErrorCode.NETWORK_ERROR
        assert exc.value.details["retryable"] is True

    @respx.mock
    async def test_actual_body_over_limit_raises_network_error(self, executor: HttpExecutor) -> None:
        """Even without a Content-Length header, streaming aborts once the byte budget is exceeded."""
        from matimo.executors.http_executor import HTTP_MAX_CONTENT_LENGTH_BYTES

        oversized_body = "x" * (HTTP_MAX_CONTENT_LENGTH_BYTES + 1)
        respx.get("https://api.example.com/test").mock(
            return_value=httpx.Response(200, text=oversized_body)
        )
        tool = _make_http_tool()
        with pytest.raises(MatimoError) as exc:
            await executor.execute(tool, {})
        assert exc.value.code == ErrorCode.NETWORK_ERROR
        assert exc.value.details["retryable"] is True

    @respx.mock
    async def test_body_within_limit_is_returned_normally(self, executor: HttpExecutor) -> None:
        respx.get("https://api.example.com/test").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool()
        result = await executor.execute(tool, {})
        assert result == {"ok": True}


class TestHttpExecutorEdgeCases:
    async def test_non_http_tool_raises(self, executor: HttpExecutor) -> None:
        """Passing a command tool to HttpExecutor raises EXECUTION_FAILED."""
        tool = ToolDefinition(
            name="cmd",
            description="test",
            execution=CommandExecution(type="command", command="echo"),
        )
        with pytest.raises(MatimoError) as exc:
            await executor.execute(tool, {})
        assert exc.value.code == ErrorCode.EXECUTION_FAILED

    @respx.mock
    async def test_parameter_encoding_applied(self, executor: HttpExecutor) -> None:
        """When parameter_encoding is set, encodings are applied before dispatch."""
        respx.post("https://api.example.com/send").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = ToolDefinition(
            name="test_encode",
            description="test",
            parameters={"payload": Parameter(type=ParameterType.OBJECT, description="p", required=True)},
            execution=HttpExecution(
                type="http",
                method="POST",
                url="https://api.example.com/send",
                body={"data": "{encoded_payload}"},
                parameter_encoding=[
                    ParameterEncodingConfig(
                        source=["payload"],
                        target="encoded_payload",
                        encoding="json_compact",
                    )
                ],
            ),
        )
        result = await executor.execute(tool, {"payload": {"key": "value"}})
        assert result["ok"] is True

    @respx.mock
    async def test_optional_query_param_omitted(self, executor: HttpExecutor) -> None:
        """Optional query params with missing value should be skipped."""
        respx.get(url__startswith="https://api.example.com/items").mock(
            return_value=httpx.Response(200, json={"items": []})
        )
        tool = ToolDefinition(
            name="list_items",
            description="test",
            parameters={
                "cursor": Parameter(type=ParameterType.STRING, description="cursor", required=False)
            },
            execution=HttpExecution(
                type="http",
                method="GET",
                url="https://api.example.com/items",
                query_params={"cursor": "{cursor}"},
            ),
        )
        # No cursor provided, optional param should be skipped (not raise)
        result = await executor.execute(tool, {})
        assert result == {"items": []}

    @respx.mock
    async def test_basic_auth_injected(self, executor: HttpExecutor) -> None:
        """Basic auth credentials should be base64-injected into Authorization header."""
        def check_auth(request: httpx.Request) -> httpx.Response:
            import base64
            expected = "Basic " + base64.b64encode(b"user:pass").decode()
            assert request.headers.get("Authorization") == expected
            return httpx.Response(200, json={"ok": True})

        respx.get("https://api.example.com/secure").mock(side_effect=check_auth)
        tool = ToolDefinition(
            name="secure_tool",
            description="test",
            execution=HttpExecution(
                type="http",
                method="GET",
                url="https://api.example.com/secure",
            ),
            authentication=AuthConfig(
                type=AuthType.BASIC,
                username_env="MY_USERNAME",
                password_env="MY_PASSWORD",
            ),
        )
        import unittest.mock
        with unittest.mock.patch.dict(os.environ, {"MY_USERNAME": "user", "MY_PASSWORD": "pass"}):
            result = await executor.execute(tool, {})
        assert result["ok"] is True

    @respx.mock
    async def test_timeout_raises_matimo_error(self, executor: HttpExecutor) -> None:
        """httpx.TimeoutException should be wrapped as TIMEOUT MatimoError."""
        respx.get("https://api.example.com/slow").mock(
            side_effect=httpx.TimeoutException("timed out")
        )
        tool = ToolDefinition(
            name="slow_tool",
            description="test",
            execution=HttpExecution(
                type="http",
                method="GET",
                url="https://api.example.com/slow",
                timeout=100,
            ),
        )
        with pytest.raises(MatimoError) as exc:
            await executor.execute(tool, {})
        assert exc.value.code == ErrorCode.TIMEOUT

    @respx.mock
    async def test_env_var_never_fills_template_placeholder(self, executor: HttpExecutor) -> None:
        """No env fallback: an omitted placeholder is missing, even when
        an env var of the same name exists. Credentials reach auth
        placeholders only via upstream auth injection into params."""
        route = respx.get("https://api.example.com/test").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool(
            headers={"Authorization": "Bearer {MY_API_TOKEN}"},
        )
        import unittest.mock
        with unittest.mock.patch.dict(os.environ, {"MY_API_TOKEN": "env_token"}):
            with pytest.raises(MatimoError) as exc_info:
                await executor.execute(tool, {})
        assert exc_info.value.code == ErrorCode.INVALID_PARAMETER
        assert not route.called

    @respx.mock
    async def test_env_var_never_fills_omitted_optional_param(self, executor: HttpExecutor) -> None:
        """An omitted optional param stays omitted; an env var sharing
        its name must not leak into the query string or body."""
        route = respx.post("https://api.example.com/test").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool(
            method="POST",
            headers={"Content-Type": "application/json"},
            body={"Subject": "{subject}", "Name": "{name}"},
            query_params={"cursor": "{cursor}"},
            params={
                "subject": Parameter(type=ParameterType.STRING, required=False),
                "cursor": Parameter(type=ParameterType.STRING, required=False),
                "name": Parameter(type=ParameterType.STRING, required=True),
            },
        )
        import unittest.mock
        env = {"subject": "env_subject", "cursor": "env_cursor"}
        with unittest.mock.patch.dict(os.environ, env):
            result = await executor.execute(tool, {"name": "Acme"})
        assert result["ok"] is True
        request = route.calls[0].request
        assert b"env_subject" not in request.content
        assert b"Subject" not in request.content
        assert "env_cursor" not in str(request.url)
        assert "cursor" not in str(request.url)

    def test_apply_basic_auth_with_credentials(self, executor: HttpExecutor) -> None:
        """_apply_basic_auth reads from creds dict when env var not set."""
        import base64
        tool = ToolDefinition(
            name="t",
            description="t",
            execution=HttpExecution(type="http", method="GET", url="https://x.com"),
            authentication=AuthConfig(
                type=AuthType.BASIC,
                username_env="U",
                password_env="P",
            ),
        )
        result = executor._apply_basic_auth({}, tool, {"U": "alice", "P": "secret"})
        expected = "Basic " + base64.b64encode(b"alice:secret").decode()
        assert result["Authorization"] == expected

    def test_apply_basic_auth_no_credentials_returns_unchanged(
        self, executor: HttpExecutor
    ) -> None:
        """_apply_basic_auth returns headers unchanged when no credentials found."""
        tool = ToolDefinition(
            name="t",
            description="t",
            execution=HttpExecution(type="http", method="GET", url="https://x.com"),
            authentication=AuthConfig(type=AuthType.BASIC),
        )
        import unittest.mock
        with unittest.mock.patch.dict(os.environ, {}, clear=True):
            result = executor._apply_basic_auth({"X-Foo": "bar"}, tool, {})
        assert "Authorization" not in result
        assert result["X-Foo"] == "bar"

    def test_apply_basic_auth_none_auth_cfg_returns_unchanged(
        self, executor: HttpExecutor
    ) -> None:
        """Cover line 229: _apply_basic_auth returns headers when auth_cfg is None."""
        tool = ToolDefinition(
            name="t",
            description="t",
            execution=HttpExecution(type="http", method="GET", url="https://x.com"),
        )  # authentication is None by default
        result = executor._apply_basic_auth({"X-Foo": "bar"}, tool, {})
        assert result == {"X-Foo": "bar"}

    @respx.mock
    async def test_credentials_never_fill_tool_param_placeholder(
        self, executor: HttpExecutor
    ) -> None:
        """The credentials dict does not fill tool-param placeholders.
        Credentials reach auth-looking placeholders only through
        upstream auth injection into params, as designed."""
        route = respx.get(url__startswith="https://api.example.com").mock(
            return_value=httpx.Response(200, json={"items": []})
        )
        tool = _make_http_tool(
            url="https://api.example.com/{path}",
            params={"path": Parameter(type=ParameterType.STRING, required=True)},
        )
        with pytest.raises(MatimoError) as exc_info:
            await executor.execute(tool, {}, credentials={"path": "items"})
        assert exc_info.value.code == ErrorCode.INVALID_PARAMETER
        assert not route.called

    @respx.mock
    async def test_missing_placeholder_raises_invalid_parameter(
        self, executor: HttpExecutor
    ) -> None:
        """Cover line 184: _template raises INVALID_PARAMETER when placeholder missing."""
        respx.get(url__startswith="https://api.example.com").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool(url="https://api.example.com/{MISSING_KEY}")
        with pytest.raises(MatimoError) as exc_info:
            await executor.execute(tool, {})  # no value provided
        assert exc_info.value.code == ErrorCode.INVALID_PARAMETER

    @respx.mock
    async def test_list_body_templated(self, executor: HttpExecutor) -> None:
        """Cover lines 206-208: _template_object handles list and non-string values."""
        respx.post("https://api.example.com/batch").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = ToolDefinition(
            name="batch_tool",
            description="test",
            parameters={"item": Parameter(type=ParameterType.STRING, required=True)},
            execution=HttpExecution(
                type="http",
                method="POST",
                url="https://api.example.com/batch",
                body={"items": ["{item}", 42]},  # list + non-string → covers 206-208
            ),
        )
        result = await executor.execute(tool, {"item": "hello"})
        assert result["ok"] is True

    @respx.mock
    async def test_optional_query_param_try_except_skips(
        self, executor: HttpExecutor
    ) -> None:
        """Cover lines 92-101: try/except when complex query param template fails."""
        respx.get(url__startswith="https://api.example.com/items").mock(
            return_value=httpx.Response(200, json={"items": []})
        )
        tool = ToolDefinition(
            name="list_items",
            description="test",
            parameters={
                "max_size": Parameter(type=ParameterType.STRING, required=False),
            },
            execution=HttpExecution(
                type="http",
                method="GET",
                url="https://api.example.com/items",
                # Complex template (not bare placeholder) with an optional param
                query_params={"limit": "max-{max_size}"},
            ),
        )
        # max_size not provided and it's optional, should be omitted via try/except
        result = await executor.execute(tool, {})
        assert result == {"items": []}

    @respx.mock
    async def test_required_query_param_complex_template_raises(
        self, executor: HttpExecutor
    ) -> None:
        """Cover line 101: raise when required query param can't be templated."""
        respx.get(url__startswith="https://api.example.com/items").mock(
            return_value=httpx.Response(200, json={"items": []})
        )
        tool = ToolDefinition(
            name="list_items",
            description="test",
            parameters={
                # Query param key 'max_size' is required
                "max_size": Parameter(type=ParameterType.STRING, required=True),
            },
            execution=HttpExecution(
                type="http",
                method="GET",
                url="https://api.example.com/items",
                # Complex template referencing an unrelated key that's missing
                query_params={"max_size": "max-{other_missing_key}"},
            ),
        )
        with pytest.raises(MatimoError) as exc_info:
            await executor.execute(tool, {"max_size": "5"})
        assert exc_info.value.code == ErrorCode.INVALID_PARAMETER


class TestTemplateObjectTypeCoverage:
    """Cover lines 218, 225-231, 233, 243, 245, 247-253 in _template_object."""

    def _make_executor(self) -> HttpExecutor:
        return HttpExecutor()

    def _make_param_def(self, param_type: str) -> object:
        return Parameter(type=ParameterType(param_type), required=False)

    def test_template_object_none_returns_none(self) -> None:
        """Line 218: None obj → None."""
        ex = self._make_executor()
        assert ex._template_object(None, {}, None, None) is None  # type: ignore[arg-type]

    def test_template_object_embed_dict_param(self) -> None:
        """Lines 217-219: single placeholder whose value is a dict → embedded directly."""
        ex = self._make_executor()
        payload = {"key": "val"}
        result = ex._template_object("{data}", {"data": payload}, None, None)  # type: ignore[arg-type]
        assert result is payload

    def test_template_object_embed_list_param(self) -> None:
        """Lines 217-219: single placeholder whose value is a list → embedded directly."""
        ex = self._make_executor()
        items = [1, 2, 3]
        result = ex._template_object("{items}", {"items": items}, None, None)  # type: ignore[arg-type]
        assert result is items

    def test_template_object_number_coerce_int(self) -> None:
        """Lines 225-231: number param with whole-number value → int."""
        ex = self._make_executor()
        param_defs = {"page_size": self._make_param_def("number")}
        result = ex._template_object("{page_size}", {"page_size": "10"}, None, param_defs)  # type: ignore[arg-type]
        assert result == 10
        assert isinstance(result, int)

    def test_template_object_number_coerce_float(self) -> None:
        """Lines 225-231: number param with decimal value → float."""
        ex = self._make_executor()
        param_defs = {"ratio": self._make_param_def("number")}
        result = ex._template_object("{ratio}", {"ratio": "3.14"}, None, param_defs)  # type: ignore[arg-type]
        assert abs(result - 3.14) < 0.001
        assert isinstance(result, float)

    def test_template_object_number_coerce_invalid_falls_through(self) -> None:
        """Lines 229-231: number param with non-numeric string → falls through to string template."""
        ex = self._make_executor()
        param_defs = {"count": self._make_param_def("number")}
        result = ex._template_object("{count}", {"count": "abc"}, None, param_defs)  # type: ignore[arg-type]
        assert result == "abc"  # no coercion, raw substitution

    def test_template_object_boolean_coerce_true_string(self) -> None:
        """Line 233: boolean param 'true' → True."""
        ex = self._make_executor()
        param_defs = {"active": self._make_param_def("boolean")}
        result = ex._template_object("{active}", {"active": "true"}, None, param_defs)  # type: ignore[arg-type]
        assert result is True

    def test_template_object_boolean_coerce_false_string(self) -> None:
        """Line 233: boolean param 'false' string → False."""
        ex = self._make_executor()
        param_defs = {"active": self._make_param_def("boolean")}
        result = ex._template_object("{active}", {"active": "false"}, None, param_defs)  # type: ignore[arg-type]
        assert result is False

    def test_template_object_boolean_coerce_python_true(self) -> None:
        """Line 233: boolean param Python True → True."""
        ex = self._make_executor()
        param_defs = {"flag": self._make_param_def("boolean")}
        result = ex._template_object("{flag}", {"flag": True}, None, param_defs)  # type: ignore[arg-type]
        assert result is True

    def test_template_object_dict_skips_empty_nested(self) -> None:
        """Lines 243, 245: empty nested dict is skipped; None nested value is skipped."""
        ex = self._make_executor()
        # Nested dict with a placeholder that resolves to None → skipped
        obj = {"outer": {"inner": "{missing}"}}
        result = ex._template_object(obj, {}, {}, None)  # type: ignore[arg-type]
        # 'outer' key should be absent because inner resolved to empty dict
        assert result == {}

    def test_template_object_dict_skips_none_value(self) -> None:
        """Line 245: dict value that templates to None is skipped."""
        ex = self._make_executor()
        # To hit the `templated is None` branch we pass a raw None as a non-string value.
        result = ex._template_object({"key": None}, {}, {}, None)  # type: ignore[arg-type]
        assert result == {}

    def test_template_object_dict_optional_invalid_param_skipped(self) -> None:
        """Lines 247-253: optional param in dict that raises INVALID_PARAMETER is skipped."""
        from unittest.mock import patch

        ex = self._make_executor()
        param_defs = {"opt": Parameter(type=ParameterType.STRING, required=False)}
        obj = {"opt": "{opt}"}

        # Patch _template_object on a nested call to raise INVALID_PARAMETER
        original = ex._template_object

        call_count = 0

        def patched(
            v: object,  # noqa: ANN001
            p: object,  # noqa: ANN001
            c: object,  # noqa: ANN001
            pd: object,  # noqa: ANN001
        ) -> object:  # noqa: ANN202
            nonlocal call_count
            call_count += 1
            if call_count > 1:  # inner recursive call → raise
                raise MatimoError("missing", ErrorCode.INVALID_PARAMETER)
            return original(v, p, c, pd)

        with patch.object(ex, "_template_object", side_effect=patched):
            result = ex._template_object(obj, {}, None, param_defs)  # type: ignore[arg-type]
        assert result == {}  # optional key was skipped

    def test_template_object_dict_required_invalid_param_raises(self) -> None:
        """Lines 247-253: required param raising INVALID_PARAMETER is re-raised."""
        from unittest.mock import patch

        ex = self._make_executor()
        param_defs = {"req": Parameter(type=ParameterType.STRING, required=True)}
        obj = {"req": "{req}"}

        original = ex._template_object
        call_count = 0

        def patched(
            v: object,  # noqa: ANN001
            p: object,  # noqa: ANN001
            c: object,  # noqa: ANN001
            pd: object,  # noqa: ANN001
        ) -> object:  # noqa: ANN202
            nonlocal call_count
            call_count += 1
            if call_count > 1:
                raise MatimoError("missing", ErrorCode.INVALID_PARAMETER)
            return original(v, p, c, pd)

        with patch.object(ex, "_template_object", side_effect=patched):
            with pytest.raises(MatimoError) as exc_info:
                ex._template_object(obj, {}, None, param_defs)  # type: ignore[arg-type]
        assert exc_info.value.code == ErrorCode.INVALID_PARAMETER


class TestHttpExecutorExecutionTimeSSRF:
    """
    Creation/approval-time validation only ever sees the raw URL with
    {placeholders} blanked out, so `url: "http://{host}/{path}"` passes
    unconditionally. These tests prove the executor itself blocks a blocked
    target once a real value is substituted in at execution time, and that
    no HTTP request is ever attempted when it does.
    """

    def _templated_tool(self) -> ToolDefinition:
        return _make_http_tool(
            url="http://{host}/latest/meta-data",
            params={"host": Parameter(type=ParameterType.STRING, description="Host", required=True)},
        )

    @respx.mock
    async def test_blocks_request_resolving_to_cloud_metadata_address(
        self, executor: HttpExecutor
    ) -> None:
        route = respx.get(url__regex=r".*").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        with pytest.raises(MatimoError) as exc_info:
            await executor.execute(self._templated_tool(), {"host": "169.254.169.254"})
        assert exc_info.value.code == ErrorCode.POLICY_DENIED
        assert not route.called

    @respx.mock
    async def test_blocks_request_resolving_to_localhost(self, executor: HttpExecutor) -> None:
        route = respx.get(url__regex=r".*").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        with pytest.raises(MatimoError) as exc_info:
            await executor.execute(self._templated_tool(), {"host": "localhost"})
        assert exc_info.value.code == ErrorCode.POLICY_DENIED
        assert not route.called

    @respx.mock
    async def test_allows_request_resolving_to_normal_external_host(
        self, executor: HttpExecutor
    ) -> None:
        route = respx.get("http://api.example.com/latest/meta-data").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        result = await executor.execute(self._templated_tool(), {"host": "api.example.com"})
        assert result["ok"] is True
        assert route.called


class TestUrlPathEncodingAndStringBody:
    """Path/query placeholder values are percent-encoded per component
    (mirrors the TypeScript executor tests); string bodies are sent raw."""

    @respx.mock
    async def test_path_param_cannot_inject_segments_query_or_fragment(
        self, executor: HttpExecutor
    ) -> None:
        route = respx.get(
            "https://api.example.com/users/..%2F..%2Fadmin%3Fx%3D1%23frag/posts/a%2Fb%20c%40d"
        ).mock(return_value=httpx.Response(200, json={"ok": True}))
        tool = _make_http_tool(
            url="https://api.example.com/users/{user_id}/posts/{post_id}",
            params={
                "user_id": Parameter(type=ParameterType.STRING, required=True),
                "post_id": Parameter(type=ParameterType.STRING, required=True),
            },
        )
        result = await executor.execute(
            tool, {"user_id": "../../admin?x=1#frag", "post_id": "a/b c@d"}
        )
        assert result["ok"] is True
        request = route.calls[0].request
        assert request.url.host == "api.example.com"
        assert request.url.raw_path == (
            b"/users/..%2F..%2Fadmin%3Fx%3D1%23frag/posts/a%2Fb%20c%40d"
        )
        assert request.url.query == b""

    @respx.mock
    @pytest.mark.parametrize(
        ("value", "encoded"),
        [
            ("..", "%2E%2E"),
            (".", "%2E"),
            ("%2F", "%252F"),
            ("a%2fb", "a%252fb"),
            ("café !*'()", "caf%C3%A9%20%21%2A%27%28%29"),
            ("a+b;c=d&e", "a%2Bb%3Bc%3Dd%26e"),
            ("report.pdf", "report.pdf"),
            ("~user-1_2", "~user-1_2"),
        ],
    )
    async def test_path_param_encoding_table(
        self, executor: HttpExecutor, value: str, encoded: str
    ) -> None:
        route = respx.get(f"https://api.example.com/items/{encoded}").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool(
            url="https://api.example.com/items/{item_id}",
            params={"item_id": Parameter(type=ParameterType.STRING, required=True)},
        )
        await executor.execute(tool, {"item_id": value})
        assert route.called

    @respx.mock
    async def test_query_placeholder_in_url_is_encoded(self, executor: HttpExecutor) -> None:
        route = respx.get("https://api.example.com/search?q=a%26b%3Dc%23d").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool(
            url="https://api.example.com/search?q={q}",
            params={"q": Parameter(type=ParameterType.STRING, required=True)},
        )
        await executor.execute(tool, {"q": "a&b=c#d"})
        request = route.calls[0].request
        assert list(request.url.params.items()) == [("q", "a&b=c#d")]

    @respx.mock
    async def test_host_placeholder_stays_raw_and_path_is_encoded(
        self, executor: HttpExecutor
    ) -> None:
        route = respx.get("https://my-store.myshopify.com/admin/1%2F2.json").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool(
            url="https://{shop_domain}/admin/{order_id}.json",
            params={
                "shop_domain": Parameter(type=ParameterType.STRING, required=True),
                "order_id": Parameter(type=ParameterType.STRING, required=True),
            },
        )
        await executor.execute(
            tool, {"shop_domain": "my-store.myshopify.com", "order_id": "1/2"}
        )
        assert route.calls[0].request.url.host == "my-store.myshopify.com"

    @respx.mock
    async def test_encoded_path_param_cannot_escape_allowed_host(
        self, executor: HttpExecutor
    ) -> None:
        route = respx.get("https://api.example.com/users/%40evil.example").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = ToolDefinition(
            name="guarded",
            description="test",
            parameters={"user_id": Parameter(type=ParameterType.STRING, required=True)},
            execution=HttpExecution(
                type="http",
                method="GET",
                url="https://api.example.com/users/{user_id}",
                allowed_hosts=["api.example.com"],
            ),
        )
        await executor.execute(tool, {"user_id": "@evil.example"})
        assert route.calls[0].request.url.host == "api.example.com"

    @respx.mock
    async def test_string_body_sent_raw_not_quoted_json(
        self, executor: HttpExecutor
    ) -> None:
        """body: '{fields_json}' sends the JSON object itself, never a
        quoted JSON string (the Salesforce provider shape)."""
        route = respx.post("https://api.example.com/records").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool(
            method="POST",
            url="https://api.example.com/records",
            headers={"Content-Type": "application/json"},
            body="{fields_json}",  # type: ignore[arg-type]
            params={"fields_json": Parameter(type=ParameterType.STRING, required=True)},
        )
        await executor.execute(tool, {"fields_json": '{"Name": "Acme Corp"}'})
        request = route.calls[0].request
        assert request.content == b'{"Name": "Acme Corp"}'
        import json

        assert json.loads(request.content) == {"Name": "Acme Corp"}

    @respx.mock
    async def test_plain_text_string_body_sent_raw(self, executor: HttpExecutor) -> None:
        route = respx.post("https://api.example.com/notes").mock(
            return_value=httpx.Response(200, json={"ok": True})
        )
        tool = _make_http_tool(
            method="POST",
            url="https://api.example.com/notes",
            headers={"Content-Type": "text/plain"},
            body="{note}",  # type: ignore[arg-type]
            params={"note": Parameter(type=ParameterType.STRING, required=True)},
        )
        await executor.execute(tool, {"note": "hello world"})
        assert route.calls[0].request.content == b"hello world"
