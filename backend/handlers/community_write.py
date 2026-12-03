"""Community-write handler group (design 3.2, 7.5, 8.2, 8.4, 14.2).

``POST /posts`` and ``POST /posts/{postId}/replies`` require an active session
and the exact Origin, consume the per-session ``create`` rate window (replays
included), and require an ``Idempotency-Key`` header. The actor comes only
from the server-resolved identity. A replay returns the original status and body.
"""

from __future__ import annotations

from typing import Any

from handlers.composition import (
    Dependencies,
    PipelineCache,
    http_entry,
    identity_service,
    rate_limiter,
)
from handlers.pipeline import AuthMode, Pipeline, Request, Response, Route
from services.posts import IDEMPOTENCY_KEY_FIELD, PostService
from services.rate_limit import RateOperation

ROOT_FIELDS = frozenset({"boardId", "title", "content"})
REPLY_FIELDS = frozenset({"content"})


def build_pipeline(deps: Dependencies) -> Pipeline:
    posts = PostService(deps.repository, clock=deps.clock)

    def create_root(request: Request) -> Response:
        result = posts.create_root(request.identity, request.body,
                                   request.header(IDEMPOTENCY_KEY_FIELD))
        return Response(result.status, result.body)

    def create_reply(request: Request) -> Response:
        result = posts.create_reply(request.identity, request.path_params.get("postId"),
                                    request.body, request.header(IDEMPOTENCY_KEY_FIELD))
        return Response(result.status, result.body)

    return Pipeline(
        [
            Route("POST /posts", create_root, auth=AuthMode.REQUIRED, body_fields=ROOT_FIELDS,
                  required_fields=ROOT_FIELDS, rate_operation=RateOperation.CREATE),
            Route("POST /posts/{postId}/replies", create_reply, auth=AuthMode.REQUIRED,
                  body_fields=REPLY_FIELDS, required_fields=REPLY_FIELDS,
                  rate_operation=RateOperation.CREATE),
        ],
        frontend_origin=deps.config.frontend_origin,
        identity=identity_service(deps),
        rate_limiter=rate_limiter(deps),
        logger=deps.logger,
    )


_cache = PipelineCache(build_pipeline)
handler: Any = http_entry(_cache)
