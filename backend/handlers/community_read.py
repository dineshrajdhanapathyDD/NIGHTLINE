"""Community-read handler group (design 3.2, 8.2, 14.2).

Public read routes. ``GET /system/status`` resolves the session optionally so
``sessionHandle`` reflects a valid cookie; an invalid cookie is anonymous.
P1 moderation routes are not registered here.
"""

from __future__ import annotations

from typing import Any

from handlers.composition import Dependencies, PipelineCache, http_entry, identity_service
from handlers.pipeline import AuthMode, Pipeline, Request, Response, Route
from services.boards import BoardService
from services.search import SearchService
from services.status import StatusService
from services.threads import ThreadService

PAGE_QUERY = frozenset({"cursor", "limit"})
SEARCH_QUERY = frozenset({"q", "boardId", "cursor", "limit"})


def build_pipeline(deps: Dependencies) -> Pipeline:
    repo = deps.repository
    status = StatusService(repo, live_ai_configured=deps.config.ai.live_ai_configured,
                           version=deps.version, clock=deps.clock)

    def list_boards(request: Request) -> Response:
        return Response(200, BoardService(repo, deps.keyring()).list_boards())

    def get_board(request: Request) -> Response:
        return Response(200, BoardService(repo, deps.keyring()).get_board(
            request.path_params.get("boardId")))

    def list_roots(request: Request) -> Response:
        return Response(200, BoardService(repo, deps.keyring()).list_roots(
            request.path_params.get("boardId"), cursor=request.query.get("cursor"),
            limit=request.query.get("limit")))

    def get_thread(request: Request) -> Response:
        return Response(200, ThreadService(repo, deps.keyring()).get_thread(
            request.path_params.get("postId"), cursor=request.query.get("cursor"),
            limit=request.query.get("limit")))

    def search(request: Request) -> Response:
        q = request.query
        return Response(200, SearchService(repo, deps.keyring(), clock=deps.clock).search(
            q.get("q"), board_id=q.get("boardId"), cursor=q.get("cursor"), limit=q.get("limit")))

    def system_status(request: Request) -> Response:
        handle = request.identity.handle if request.identity is not None else None
        return Response(200, status.status(session_handle=handle))

    return Pipeline(
        [
            Route("GET /boards", list_boards),
            Route("GET /boards/{boardId}", get_board),
            Route("GET /boards/{boardId}/posts", list_roots, query_fields=PAGE_QUERY),
            Route("GET /posts/{postId}", get_thread, query_fields=PAGE_QUERY),
            Route("GET /search", search, query_fields=SEARCH_QUERY),
            Route("GET /system/status", system_status, auth=AuthMode.OPTIONAL),
        ],
        frontend_origin=deps.config.frontend_origin,
        identity=identity_service(deps),
        logger=deps.logger,
    )


_cache = PipelineCache(build_pipeline)
handler: Any = http_entry(_cache)
