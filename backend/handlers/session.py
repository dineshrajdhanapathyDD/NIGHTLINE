"""Session handler group (design 3.2, 8.2, 8.3, 14.2).

Routes:

* ``POST /sessions``: guest or configured demo session; 201 ``{session}`` and
  the ``__Host-`` session cookie. Origin is always checked. ``role``,
  ``userId`` and ``claims`` are accepted and ignored (requirement 2.7).
* ``GET /sessions/current``: 200 ``{session}`` for a valid session, else 401.
* ``DELETE /sessions/current``: invalidates the session when it still
  resolves and always returns 204 with a clearing cookie, including when the
  cookie is missing, expired, or otherwise invalid. Origin is always checked.
"""

from __future__ import annotations

from typing import Any

from handlers.composition import Dependencies, PipelineCache, http_entry, identity_service
from handlers.pipeline import AuthMode, Pipeline, Request, Response, Route
from shared.errors import ErrorCode, SafeError

CREATE_FIELDS = frozenset({"handle", "accountType", "demoCredential", "role", "userId", "claims"})


def build_pipeline(deps: Dependencies) -> Pipeline:
    identity = identity_service(deps)
    pipeline: Pipeline

    def create(request: Request) -> Response:
        issued = identity.create_session(request.body or {})
        return Response(201, {"session": issued.public()}, cookies=[pipeline.session_cookie(issued)])

    def current(request: Request) -> Response:
        assert request.identity is not None
        return Response(200, {"session": request.identity.public()})

    def delete(request: Request) -> Response:
        if request.credential:
            try:
                identity.logout(request.credential)
            except SafeError as exc:
                if exc.code not in (ErrorCode.UNAUTHENTICATED, ErrorCode.FORBIDDEN):
                    raise
        return Response(204, cookies=[pipeline.clear_session_cookie()])

    pipeline = Pipeline(
        [
            Route("POST /sessions", create, body_fields=CREATE_FIELDS,
                  required_fields=frozenset({"handle"}), check_origin=True),
            Route("GET /sessions/current", current, auth=AuthMode.REQUIRED),
            Route("DELETE /sessions/current", delete, auth=AuthMode.OPTIONAL, check_origin=True),
        ],
        frontend_origin=deps.config.frontend_origin,
        identity=identity,
        logger=deps.logger,
    )
    return pipeline


_cache = PipelineCache(build_pipeline)
handler: Any = http_entry(_cache)
