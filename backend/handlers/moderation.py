"""P1 moderation handler group (design 1.4, 3.2, 4.4 AP21-AP23, 7.1).

Every route is gated by ``Moderation_Enabled``: when it is false the pipeline
returns 404 at step 2, before body parsing, Origin, session, or rate checks.

* ``POST /posts/{postId}/report``: active session, exact Origin,
  ``Idempotency-Key`` header, per-session ``report`` rate window (replays
  included), body ``{reason}``; 202 with the new or existing open report.
* ``GET /moderation/reports``: active session; query ``status``, ``cursor``,
  ``limit``.
* ``PATCH /moderation/reports/{reportId}``: active session, exact Origin,
  body ``{status, version}``.

Authorization for the queue and review is not decided here. ``ModerationService``
re-checks the moderator role against the stored user on every call and returns
403 with no report data otherwise.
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
from services.moderation import ModerationService
from services.posts import IDEMPOTENCY_KEY_FIELD
from services.rate_limit import RateOperation

REPORT_FIELDS = frozenset({"reason"})
REVIEW_FIELDS = frozenset({"status", "version"})
QUEUE_QUERY = frozenset({"status", "cursor", "limit"})


def build_pipeline(deps: Dependencies) -> Pipeline:
    enabled = deps.config.features.moderation_enabled

    def service() -> ModerationService:
        # Built per request so the cursor keyring is read through the bounded secret cache.
        return ModerationService(deps.repository, deps.keyring(), enabled=enabled, clock=deps.clock)

    def create_report(request: Request) -> Response:
        result = service().create_report(request.identity, request.path_params.get("postId"),
                                         request.body, request.header(IDEMPOTENCY_KEY_FIELD))
        return Response(result.status, result.body)

    def list_reports(request: Request) -> Response:
        q = request.query
        return Response(200, service().list_reports(request.identity, status=q.get("status"),
                                                    cursor=q.get("cursor"), limit=q.get("limit")))

    def review_report(request: Request) -> Response:
        return Response(200, service().review_report(
            request.identity, request.path_params.get("reportId"), request.body))

    def gate() -> bool:
        return enabled

    return Pipeline(
        [
            Route("POST /posts/{postId}/report", create_report, auth=AuthMode.REQUIRED,
                  body_fields=REPORT_FIELDS, required_fields=REPORT_FIELDS,
                  rate_operation=RateOperation.REPORT, enabled=gate),
            Route("GET /moderation/reports", list_reports, auth=AuthMode.REQUIRED,
                  query_fields=QUEUE_QUERY, enabled=gate),
            Route("PATCH /moderation/reports/{reportId}", review_report, auth=AuthMode.REQUIRED,
                  body_fields=REVIEW_FIELDS, required_fields=REVIEW_FIELDS, enabled=gate),
        ],
        frontend_origin=deps.config.frontend_origin,
        identity=identity_service(deps),
        rate_limiter=rate_limiter(deps),
        logger=deps.logger,
    )


_cache = PipelineCache(build_pipeline)
handler: Any = http_entry(_cache)
