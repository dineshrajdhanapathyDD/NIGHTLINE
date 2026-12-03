"""Task 27.1: optional MCP adapter over the existing services (Requirement 22.1-22.5).

In-process only: ``InMemoryRepository`` seeded from ``sample-data/``,
``FakeSecretProvider``, ``FixedClock``. Nothing contacts AWS. The server module
is loaded by path because ``backend/mcp/`` is intentionally not a regular
package (it would shadow the official ``mcp`` SDK).
"""

from __future__ import annotations

import importlib.util
import io
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from handlers.composition import Dependencies, identity_service
from repositories.memory import InMemoryRepository
from services.moderation import ModerationService
from shared.clock import FixedClock
from shared.config import AppConfig, FeatureFlags
from shared.logging import StructuredLogger
from shared.secrets import FakeSecretProvider
from tools.budget import ToolBudget
from tools.community_tools import CommunityTools, UNTRUSTED_LABEL
from tools.flag_post import FLAG_POST_SCHEMA, flag_idempotency_key

BACKEND = Path(__file__).resolve().parents[2]
SERVER_PATH = BACKEND / "mcp" / "server.py"
PEPPER = "/nightline/dev/session-pepper"
CURSOR_KEY = "/nightline/dev/cursor-key"
NOW = datetime(2026, 12, 2, 22, 15, 30, tzinfo=timezone.utc)
ROOT_ID = "5eed0000-0000-4000-8000-000000000001"
MISSING_ID = "00000000-0000-4000-8000-0000000000ff"
REASON = "Off-topic advertising in a technical thread."
READ_TOOLS = ["list_boards", "search_posts", "get_thread", "summarize_board"]


def _load_server() -> ModuleType:
    spec = importlib.util.spec_from_file_location("nightline_mcp_server", SERVER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


server = _load_server()


class FailingRepository(InMemoryRepository):
    fail = False

    def get_post(self, post_id: str) -> Any:
        if self.fail:
            raise RuntimeError("boom: table nightline-dev-main at 10.0.0.1 key PK=POST#x")
        return super().get_post(post_id)


def make_deps(*, mcp: bool = True, moderation: bool = False,
              repo: InMemoryRepository | None = None,
              secrets: dict[str, str] | None = None) -> Dependencies:
    config = AppConfig(env="dev", frontend_origin="https://nightline.example.com",
                       table_name="nightline-dev-main", session_hash_pepper_parameter=PEPPER,
                       cursor_signing_key_parameter=CURSOR_KEY,
                       features=FeatureFlags(moderation_enabled=moderation, mcp_enabled=mcp))
    values = {PEPPER: "p" * 48, CURSOR_KEY: "c" * 48} if secrets is None else secrets
    return Dependencies(config=config,
                        repository=repo if repo is not None else InMemoryRepository.from_sample_data(),
                        secrets=FakeSecretProvider(values), clock=FixedClock(NOW),
                        logger=StructuredLogger(io.StringIO()))


def guest_credential(deps: Dependencies, handle: str = "NightOwl_7") -> str:
    return identity_service(deps).create_session({"handle": handle, "accountType": "guest"}).credential


def community(deps: Dependencies) -> CommunityTools:
    from services.boards import BoardService
    from services.search import SearchService
    from services.threads import ThreadService

    keyring, repo = deps.keyring(), deps.repository
    return CommunityTools(BoardService(repo, keyring), ThreadService(repo, keyring),
                          SearchService(repo, keyring, clock=deps.clock), clock=deps.clock,
                          logger=StructuredLogger(io.StringIO()))


def state(repo: InMemoryRepository) -> tuple[Any, ...]:
    return (dict(repo._posts), dict(repo._reports), dict(repo._idempotency),
            dict(repo._report_dedupe), dict(repo._boards))


def assert_safe_error(outcome: Any, code: str) -> dict[str, Any]:
    assert outcome.is_error is True
    error = outcome.payload["error"]
    assert set(error) <= {"code", "message", "requestId", "fields"}
    assert error["code"] == code and error["message"] and error["requestId"]
    text = json.dumps(outcome.payload)
    for leak in ("Traceback", "boom", "nightline-dev-main", "10.0.0.1", "PK=", PEPPER, CURSOR_KEY):
        assert leak not in text
    return error


# --------------------------------------------------------------------------- packaging and gate


def test_mcp_directory_does_not_shadow_the_sdk() -> None:
    assert not (BACKEND / "mcp" / "__init__.py").exists()
    import mcp

    assert mcp.__file__ is not None and "site-packages" in Path(mcp.__file__).parts


def test_adapter_refuses_to_run_when_mcp_disabled() -> None:
    with pytest.raises(server.McpDisabledError):
        server.NightlineMcpAdapter(make_deps(mcp=False))


@pytest.mark.parametrize("environ", [{}, {"MCP_ENABLED": "false"}, {"MCP_ENABLED": ""}])
def test_main_refuses_to_start_when_disabled(environ: dict[str, str]) -> None:
    err = io.StringIO()
    assert server.main(environ, stderr=err) == server.EXIT_DISABLED
    assert "refusing to start" in err.getvalue() and "MCP_ENABLED" in err.getvalue()


def test_main_reports_malformed_flag_without_echoing_value() -> None:
    err = io.StringIO()
    assert server.main({"MCP_ENABLED": "yes-please-xyz"}, stderr=err) == server.EXIT_CONFIG
    assert "MCP_ENABLED" in err.getvalue() and "yes-please-xyz" not in err.getvalue()


# --------------------------------------------------------------------------- tool registry


def test_tool_list_without_moderation_is_the_four_read_tools() -> None:
    deps = make_deps()
    adapter = server.NightlineMcpAdapter(deps, caller_credential=guest_credential(deps))
    tools = adapter.list_tools()
    assert [t["name"] for t in tools] == READ_TOOLS
    sysop = {s["name"]: s for s in CommunityTools.schemas()}
    for tool in tools:
        assert tool["inputSchema"] == sysop[tool["name"]]["parameters"]
        assert tool["inputSchema"]["additionalProperties"] is False
        assert tool["description"] == sysop[tool["name"]]["description"]


def test_flag_post_absent_without_caller_identity() -> None:
    for credential in (None, "", "   "):
        adapter = server.NightlineMcpAdapter(make_deps(moderation=True), caller_credential=credential)
        assert adapter.tool_names() == tuple(READ_TOOLS)
        assert adapter.flag_post_enabled is False


def test_flag_post_registered_only_with_moderation_and_caller() -> None:
    deps = make_deps(moderation=True)
    credential = guest_credential(deps)
    adapter = server.NightlineMcpAdapter(deps, caller_credential=credential)
    assert adapter.tool_names() == (*READ_TOOLS, "flag_post")
    flag = adapter.list_tools()[-1]
    assert flag["inputSchema"] == FLAG_POST_SCHEMA["parameters"]
    assert credential not in repr(adapter)
    off = make_deps(moderation=False)
    assert "flag_post" not in server.NightlineMcpAdapter(
        off, caller_credential=guest_credential(off)).tool_names()


# --------------------------------------------------------------------------- parity and bounds


@pytest.mark.parametrize("name,args", [
    ("list_boards", {}),
    ("list_boards", None),
    ("search_posts", {"query": "serverless", "limit": 5}),
    ("search_posts", {"query": "serverless", "boardId": "CLOUD_LAB"}),
    ("get_thread", {"threadId": ROOT_ID, "replyLimit": 3}),
    ("get_thread", {"threadId": ROOT_ID, "replyLimit": 0}),
    ("summarize_board", {"boardId": "TECH_TALK", "postLimit": 3}),
])
def test_results_match_community_tools_call(name: str, args: Any) -> None:
    deps = make_deps()
    adapter = server.NightlineMcpAdapter(deps)
    outcome = adapter.call_tool(name, args)
    expected = community(deps).call(name, args, ToolBudget(deps.repository.work))
    assert outcome.is_error is False
    assert outcome.payload == expected
    assert outcome.payload["dataLabel"] == UNTRUSTED_LABEL and "userId" not in json.dumps(outcome.payload)


def test_each_call_gets_a_fresh_budget() -> None:
    adapter = server.NightlineMcpAdapter(make_deps())
    for _ in range(10):  # well past the six-call per-budget limit
        assert adapter.call_tool("list_boards", {}).is_error is False


def test_result_bounds_are_the_tool_bounds() -> None:
    adapter = server.NightlineMcpAdapter(make_deps())
    out = adapter.call_tool("search_posts", {"query": "the nightline bbs serverless", "limit": 2})
    assert out.is_error is False and len(out.payload["results"]) <= 2
    assert all(len(r["excerpt"]) <= 240 for r in out.payload["results"])
    error = assert_safe_error(adapter.call_tool("search_posts", {"query": "serverless", "limit": 21}),
                              "VALIDATION_ERROR")
    assert "limit" in error["fields"]
    assert_safe_error(adapter.call_tool("get_thread", {"threadId": ROOT_ID, "replyLimit": 31}),
                      "VALIDATION_ERROR")


@pytest.mark.parametrize("name,args", [
    ("search_posts", {"query": "x"}),
    ("search_posts", {}),
    ("search_posts", {"query": "serverless", "evil": True}),
    ("get_thread", {"threadId": "not-a-uuid"}),
    ("summarize_board", {"boardId": "NOT_A_BOARD"}),
    ("list_boards", "drop everything"),
    ("list_boards", {"boardId": "TECH_TALK"}),
    ("get_recent_posts", {}),  # a Sysop tool that MCP does not expose
    ("flag_post", {"postId": ROOT_ID, "reason": REASON}),  # not registered here
    ("delete_post", {"postId": ROOT_ID}),
    (None, {}),
])
def test_invalid_calls_return_safe_errors_and_change_nothing(name: Any, args: Any) -> None:
    deps = make_deps()
    before = state(deps.repository)
    outcome = server.NightlineMcpAdapter(deps).call_tool(name, args)
    assert_safe_error(outcome, "VALIDATION_ERROR")
    assert state(deps.repository) == before


def test_reply_id_and_unknown_thread_use_service_errors() -> None:
    deps = make_deps()
    adapter = server.NightlineMcpAdapter(deps)
    reply_id = community(deps).call("get_thread", {"threadId": ROOT_ID, "replyLimit": 1},
                                    ToolBudget(deps.repository.work))["replies"][0]["postId"]
    assert_safe_error(adapter.call_tool("get_thread", {"threadId": reply_id}), "ROOT_POST_REQUIRED")
    assert_safe_error(adapter.call_tool("get_thread", {"threadId": MISSING_ID}), "NOT_FOUND")


def test_internal_failures_become_generic_safe_errors() -> None:
    repo = FailingRepository.from_sample_data()
    repo.fail = True
    adapter = server.NightlineMcpAdapter(make_deps(repo=repo))
    assert_safe_error(adapter.call_tool("get_thread", {"threadId": ROOT_ID}), "DEPENDENCY_UNAVAILABLE")
    missing_key = server.NightlineMcpAdapter(make_deps(secrets={PEPPER: "p" * 48}))
    assert_safe_error(missing_key.call_tool("list_boards", {}), "DEPENDENCY_UNAVAILABLE")


def test_logs_go_to_the_configured_stream_not_stdout(capsys: pytest.CaptureFixture[str]) -> None:
    deps = make_deps()
    server.NightlineMcpAdapter(deps).call_tool("search_posts", {"query": "serverless"})
    assert capsys.readouterr().out == ""
    lines = [json.loads(line) for line in deps.logger._stream.getvalue().splitlines()]  # type: ignore[union-attr]
    mcp_lines = [e for e in lines if e["event"] == "mcp.tool"]
    assert mcp_lines and mcp_lines[-1]["toolName"] == "search_posts"
    assert "serverless" not in deps.logger._stream.getvalue()  # type: ignore[union-attr]


# --------------------------------------------------------------------------- flag_post (P1)


@pytest.fixture
def flag_env() -> dict[str, Any]:
    deps = make_deps(moderation=True)
    credential = guest_credential(deps)
    adapter = server.NightlineMcpAdapter(deps, caller_credential=credential)
    return {"deps": deps, "adapter": adapter, "credential": credential}


def test_flag_post_creates_one_idempotent_report_via_the_service(flag_env: dict[str, Any]) -> None:
    deps, adapter = flag_env["deps"], flag_env["adapter"]
    posts_before = dict(deps.repository._posts)
    first = adapter.call_tool("flag_post", {"postId": ROOT_ID, "reason": REASON})
    assert first.is_error is False
    assert first.payload["tool"] == "flag_post" and first.payload["dataLabel"] == UNTRUSTED_LABEL
    assert (first.payload["postId"], first.payload["status"], first.payload["existing"]) == (
        ROOT_ID, "open", False)
    again = adapter.call_tool("flag_post", {"postId": ROOT_ID, "reason": REASON})
    assert again.payload["reportId"] == first.payload["reportId"] and again.payload["existing"] is True
    assert len(deps.repository._reports) == 1
    assert dict(deps.repository._posts) == posts_before  # the post is never changed

    # Same result as the application service for the same caller, post, reason, and key.
    identity = identity_service(deps).resolve(flag_env["credential"])
    service = ModerationService(deps.repository, deps.keyring(), enabled=True, clock=deps.clock)
    replay = service.create_report(identity, ROOT_ID, {"reason": REASON},
                                   flag_idempotency_key(identity.user_id, ROOT_ID, REASON))
    assert replay.body["report"]["reportId"] == first.payload["reportId"]


@pytest.mark.parametrize("args,code", [
    ({"postId": ROOT_ID, "reason": "too short"}, "VALIDATION_ERROR"),
    ({"postId": ROOT_ID}, "VALIDATION_ERROR"),
    ({"postId": "nope", "reason": REASON}, "VALIDATION_ERROR"),
    ({"postId": ROOT_ID, "reason": REASON, "status": "reviewed"}, "VALIDATION_ERROR"),
    ({"postId": MISSING_ID, "reason": REASON}, "NOT_FOUND"),
])
def test_flag_post_invalid_input_writes_nothing(flag_env: dict[str, Any], args: dict[str, Any],
                                                code: str) -> None:
    deps = flag_env["deps"]
    before = state(deps.repository)
    assert_safe_error(flag_env["adapter"].call_tool("flag_post", args), code)
    assert state(deps.repository) == before


def test_flag_post_with_unresolvable_caller_is_unauthenticated() -> None:
    deps = make_deps(moderation=True)
    adapter = server.NightlineMcpAdapter(deps, caller_credential="not-a-session-credential")
    assert "flag_post" in adapter.tool_names()
    assert_safe_error(adapter.call_tool("flag_post", {"postId": ROOT_ID, "reason": REASON}),
                      "UNAUTHENTICATED")
    assert deps.repository._reports == {}


def test_flag_post_uses_the_report_rate_window(flag_env: dict[str, Any]) -> None:
    adapter = flag_env["adapter"]
    for _ in range(10):
        assert adapter.call_tool("flag_post", {"postId": ROOT_ID, "reason": REASON}).is_error is False
    assert_safe_error(adapter.call_tool("flag_post", {"postId": ROOT_ID, "reason": REASON}),
                      "RATE_LIMITED")


# --------------------------------------------------------------------------- MCP SDK binding


def test_sdk_server_lists_and_calls_tools_in_process() -> None:
    import anyio
    from mcp import Client

    deps = make_deps()
    adapter = server.NightlineMcpAdapter(deps)
    mcp_server = server.build_server(adapter)
    expected = adapter.call_tool("search_posts", {"query": "serverless", "limit": 3}).payload

    async def run() -> tuple[Any, Any, Any]:
        async with Client(mcp_server, mode="legacy") as client:
            listed = await client.list_tools()
            ok = await client.call_tool("search_posts", {"query": "serverless", "limit": 3})
            bad = await client.call_tool("search_posts", {"query": "x"})
            return listed, ok, bad

    listed, ok, bad = anyio.run(run)
    assert [t.name for t in listed.tools] == READ_TOOLS
    assert listed.tools[1].input_schema["additionalProperties"] is False
    assert ok.is_error is False and ok.structured_content == expected
    assert json.loads(ok.content[0].text) == expected
    assert bad.is_error is True and bad.structured_content["error"]["code"] == "VALIDATION_ERROR"
