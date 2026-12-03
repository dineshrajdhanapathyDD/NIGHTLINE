"""Sysop handler group (design 3.2, 8.2, 10; Requirements 7.1, 7.6-7.9, 8.8, 8.9, 9.7, 18.3).

``POST /sysop/chat`` requires an active session and the exact Origin, accepts
only ``{question, boardId?, threadId?}``, and consumes the per-session ``sysop``
rate window (30 per UTC hour) before any retrieval. The orchestrator returns
``{answer, mode, citations, observedAt, availability}`` with 200, or a
retryable 503 ``SYSOP_UNAVAILABLE`` when neither live nor fallback can answer.

P0 registers no report or flag route and gives the Sysop no write tool.
"""

from __future__ import annotations

from typing import Any

from agents.orchestrator import SysopOrchestrator
from agents.strands_adapter import LivePlanner
from handlers.composition import (
    Dependencies,
    PipelineCache,
    http_entry,
    identity_service,
    rate_limiter,
)
from handlers.pipeline import AuthMode, Pipeline, Request, Response, Route
from services.boards import BoardService
from services.rate_limit import RateOperation
from services.search import SearchService
from services.threads import ThreadService
from shared.errors import ErrorCode, SafeError
from tools.community_tools import CommunityTools

CHAT_FIELDS = frozenset({"question", "boardId", "threadId"})
CHAT_REQUIRED = frozenset({"question"})


def build_pipeline(deps: Dependencies) -> Pipeline:
    repo = deps.repository
    live = (LivePlanner(deps.config.ai, agent_factory=deps.sysop_agent_factory, clock=deps.clock,
                        logger=deps.logger, region_name=deps.region)
            if deps.config.ai.live_ai_configured else None)

    def chat(request: Request) -> Response:
        try:
            keyring = deps.keyring()
        except SafeError:
            raise SafeError(ErrorCode.SYSOP_UNAVAILABLE) from None
        tools = CommunityTools(BoardService(repo, keyring), ThreadService(repo, keyring),
                               SearchService(repo, keyring, clock=deps.clock),
                               clock=deps.clock, logger=deps.logger)
        orchestrator = SysopOrchestrator(tools, repo.work, ai_config=deps.config.ai,
                                         status_repo=repo, region=deps.region, live_planner=live,
                                         clock=deps.clock, logger=deps.logger)
        body = request.body or {}
        return Response(200, orchestrator.answer(body.get("question"), body.get("boardId"),
                                                 body.get("threadId")))

    return Pipeline(
        [Route("POST /sysop/chat", chat, auth=AuthMode.REQUIRED, body_fields=CHAT_FIELDS,
               required_fields=CHAT_REQUIRED, rate_operation=RateOperation.SYSOP)],
        frontend_origin=deps.config.frontend_origin,
        identity=identity_service(deps),
        rate_limiter=rate_limiter(deps),
        logger=deps.logger,
    )


_cache = PipelineCache(build_pipeline)
handler: Any = http_entry(_cache)
