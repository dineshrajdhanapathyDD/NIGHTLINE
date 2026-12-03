"""Shared HTTP pipeline for API Gateway HTTP API payload v2 events.

Design section 7.1 fixes the order of checks. ``Pipeline.handle`` applies them
in exactly this order, and a failing step stops the request before any later
step runs:

1. Request ID and request context, bound before anything is parsed.
2. Route and method allowlist, then the route's feature gate (404 otherwise).
3. Transport checks: body size limit of 32 KiB measured on the encoded body,
   and on the decoded bytes for a base64 body, returning 413 before parsing;
   ``Content-Type: application/json`` whenever a body is present.
4. Schema checks: strict JSON parse, object-only bodies, unknown body fields
   and unknown query parameters rejected per route.
5. Exact ``Origin`` match against ``FRONTEND_ORIGIN`` on state-changing
   requests that are cookie-authenticated (or flagged, such as ``POST /sessions``).
6. Session resolution from the ``__Host-nightline_session`` cookie.
7. Authorization: the route's auth requirement.
8. Rate limiting for the route's operation, keyed by the resolved session.
9. Route handler (application service call).
10. Safe_Error mapping for any exception and the structured completion log.

Every response carries ``Cache-Control: no-store``, ``X-Content-Type-Options:
nosniff`` and ``X-Request-Id``. The completion log contains route, method,
status, outcome, error code and latency only: never bodies, cookies, headers,
or credentials.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Callable, Iterable, Mapping

from services.identity import SESSION_COOKIE_NAME, Identity, IdentityService, IssuedSession
from services.rate_limit import RateLimiter, RateOperation
from shared import request_context
from shared.errors import ErrorCode, SafeError, to_safe_error
from shared.logging import StructuredLogger
from shared.metrics import UNMATCHED_ROUTE, MetricsEmitter, default_emitter

MAX_BODY_BYTES = 32 * 1024
# A base64 body longer than this cannot decode to MAX_BODY_BYTES or fewer.
_MAX_BASE64_CHARS = -(-MAX_BODY_BYTES // 3) * 4
MAX_COOKIES = 50
MAX_COOKIE_VALUE_CHARS = 256
STATE_CHANGING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_ALLOWED_METHODS = STATE_CHANGING_METHODS | {"GET", "HEAD"}
_ROUTE_KEY_RE = re.compile(r"^(GET|HEAD|POST|PUT|PATCH|DELETE) /[A-Za-z0-9/{}_.-]*$")
_SAFE_FIELD_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
_CREDENTIAL_CHARS_RE = re.compile(r"^[A-Za-z0-9_.-]{1,256}$")
_EXPIRED = "Thu, 01 Jan 1970 00:00:00 GMT"

SECURITY_HEADERS: Mapping[str, str] = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
}
JSON_CONTENT_TYPE = "application/json; charset=utf-8"


class AuthMode(StrEnum):
    NONE = "none"  # the session cookie is not read
    OPTIONAL = "optional"  # resolved when valid; an invalid cookie means anonymous
    REQUIRED = "required"  # 401/403 unless an active identity resolves


# --------------------------------------------------------------------------- cookies


def session_cookie(credential: str, max_age_seconds: int, *, cross_site: bool = False) -> str:
    """``Set-Cookie`` value for a session (design 9.1).

    ``__Host-`` prefix, ``Secure``, ``HttpOnly``, ``Path=/`` and no ``Domain``.
    ``SameSite=Lax`` for the same-origin Amplify proxy; ``SameSite=None`` only
    for an explicitly configured cross-site development API. ``Max-Age``
    matches the server session lifetime.
    """
    if not isinstance(credential, str) or not _CREDENTIAL_CHARS_RE.fullmatch(credential):
        raise ValueError("credential has unexpected characters")
    if isinstance(max_age_seconds, bool) or not isinstance(max_age_seconds, int) or max_age_seconds < 1:
        raise ValueError("max_age_seconds must be a positive integer")
    same_site = "None" if cross_site else "Lax"
    return (f"{SESSION_COOKIE_NAME}={credential}; Max-Age={max_age_seconds}; Path=/; "
            f"Secure; HttpOnly; SameSite={same_site}")


def issued_session_cookie(issued: IssuedSession, *, cross_site: bool = False) -> str:
    return session_cookie(issued.credential, issued.max_age_seconds, cross_site=cross_site)


def clear_session_cookie(*, cross_site: bool = False) -> str:
    """``Set-Cookie`` value that removes the session cookie in the browser."""
    same_site = "None" if cross_site else "Lax"
    return (f"{SESSION_COOKIE_NAME}=; Max-Age=0; Expires={_EXPIRED}; Path=/; "
            f"Secure; HttpOnly; SameSite={same_site}")


def _cookie_pairs(event: Mapping[str, Any], headers: Mapping[str, str]) -> Iterable[str]:
    cookies = event.get("cookies")
    if isinstance(cookies, list):
        return [c for c in cookies if isinstance(c, str)]
    raw = headers.get("cookie")
    return raw.split(";") if raw else []


def _session_credential(event: Mapping[str, Any], headers: Mapping[str, str]) -> str | None:
    """Strict cookie parse. Returns None when absent, "" when present but unusable."""
    values: set[str] = set()
    pairs = list(_cookie_pairs(event, headers))
    for pair in pairs[:MAX_COOKIES]:
        name, sep, value = pair.strip().partition("=")
        if sep and name.strip() == SESSION_COOKIE_NAME:
            values.add(value.strip())
    if not values:
        return None
    if len(values) != 1 or len(pairs) > MAX_COOKIES:
        return ""  # ambiguous: never pick one of several session cookies
    value = values.pop()
    return value if 0 < len(value) <= MAX_COOKIE_VALUE_CHARS else ""


# --------------------------------------------------------------------------- types


@dataclass(frozen=True)
class Request:
    """Validated request handed to a route handler."""

    request_id: str
    route_key: str
    method: str
    path_params: Mapping[str, str]
    query: Mapping[str, str]
    body: Mapping[str, Any] | None
    identity: Identity | None
    credential: str | None = field(default=None, repr=False)
    headers: Mapping[str, str] = field(default_factory=dict, repr=False)

    def header(self, name: str) -> str | None:
        return self.headers.get(name.lower())


@dataclass
class Response:
    status: int = 200
    body: Any = None
    headers: Mapping[str, str] = field(default_factory=dict)
    cookies: list[str] = field(default_factory=list)


Handler = Callable[[Request], Response]


@dataclass(frozen=True)
class Route:
    """One allowlisted route.

    ``body_fields`` is the complete set of accepted top-level body members;
    ``None`` means the route accepts no body. ``check_origin`` forces the
    Origin check on a state-changing route without a session (``POST /sessions``).
    """

    route_key: str
    handler: Handler
    auth: AuthMode = AuthMode.NONE
    body_fields: frozenset[str] | None = None
    required_fields: frozenset[str] = frozenset()
    body_required: bool = True
    query_fields: frozenset[str] = frozenset()
    check_origin: bool = False
    rate_operation: RateOperation | None = None
    enabled: Callable[[], bool] | None = None

    def __post_init__(self) -> None:
        if not _ROUTE_KEY_RE.fullmatch(self.route_key):
            raise ValueError("route_key must look like 'METHOD /path'")
        if self.body_fields is None and self.required_fields:
            raise ValueError("required_fields need body_fields")
        if self.body_fields is not None and not self.required_fields <= self.body_fields:
            raise ValueError("required_fields must be a subset of body_fields")
        if self.body_fields is not None and self.method not in STATE_CHANGING_METHODS:
            raise ValueError("only state-changing routes accept a body")
        if self.rate_operation is not None and self.auth is not AuthMode.REQUIRED:
            raise ValueError("rate-limited routes require an authenticated session")

    @property
    def method(self) -> str:
        return self.route_key.split(" ", 1)[0]

    @property
    def state_changing(self) -> bool:
        return self.method in STATE_CHANGING_METHODS


def _invalid(field_name: str, guidance: str) -> SafeError:
    return SafeError(ErrorCode.VALIDATION_ERROR, fields={field_name: guidance})


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _invalid("body", "Contains a duplicate field.")
        result[key] = value
    return result


def _reject_constant(_: str) -> Any:
    raise _invalid("body", "Must be valid JSON.")


def _unknown_fields_error(names: Iterable[str], fallback: str) -> SafeError:
    safe = sorted(n for n in names if _SAFE_FIELD_NAME_RE.fullmatch(n))
    if safe and len(safe) == len(list(names)):
        return SafeError(ErrorCode.VALIDATION_ERROR, fields={n: "Unknown field." for n in safe})
    return _invalid(fallback, "Contains unknown fields.")


# --------------------------------------------------------------------------- pipeline


class Pipeline:
    def __init__(
        self,
        routes: Iterable[Route],
        *,
        frontend_origin: str,
        identity: IdentityService | None = None,
        rate_limiter: RateLimiter | None = None,
        logger: StructuredLogger | None = None,
        cross_site_cookies: bool = False,
        metrics: MetricsEmitter | None = None,
    ) -> None:
        if not isinstance(frontend_origin, str) or not frontend_origin or "*" in frontend_origin:
            raise ValueError("an exact frontend origin is required")
        self._routes: dict[str, Route] = {}
        for route in routes:
            if route.route_key in self._routes:
                raise ValueError("duplicate route")
            if route.auth is not AuthMode.NONE and identity is None:
                raise ValueError("routes that read sessions need an identity service")
            if route.rate_operation is not None and rate_limiter is None:
                raise ValueError("rate-limited routes need a rate limiter")
            self._routes[route.route_key] = route
        self._origin = frontend_origin
        self._identity = identity
        self._limiter = rate_limiter
        self._log = logger or StructuredLogger()
        self._metrics = metrics if metrics is not None else default_emitter()
        self.cross_site_cookies = cross_site_cookies

    def session_cookie(self, issued: IssuedSession) -> str:
        return issued_session_cookie(issued, cross_site=self.cross_site_cookies)

    def clear_session_cookie(self) -> str:
        return clear_session_cookie(cross_site=self.cross_site_cookies)

    def __call__(self, event: Mapping[str, Any], context: object = None) -> dict[str, Any]:
        return self.handle(event, context)

    def handle(self, event: Mapping[str, Any], context: object = None) -> dict[str, Any]:
        event = event if isinstance(event, Mapping) else {}
        ctx = request_context.context_from_event(event)  # step 1, before parsing
        token = request_context.set_current(ctx)
        method = _http_method(event)
        try:
            try:
                response = self._serialize(ctx.request_id, self._run(event, ctx.request_id))
                error_code = None
            except Exception as exc:  # every failure becomes a Safe_Error
                safe = to_safe_error(exc)
                if not isinstance(exc, SafeError):
                    self._log.error("request.unexpected_exception", reasonCategory="unhandled")
                response = safe.to_response(ctx.request_id)
                error_code = safe.code.value
            status = int(response["statusCode"])
            self._log.request_completed(
                status_code=status,
                outcome="success" if status < 400 else "error",
                error_code=error_code,
                method=method,
            )
            # One EMF request metric. Only an allowlisted route template is used
            # as the dimension; anything unmatched collapses to one value.
            route_key = event.get("routeKey")
            self._metrics.request(
                route=route_key if isinstance(route_key, str) and route_key in self._routes else UNMATCHED_ROUTE,
                status_code=status,
                latency_ms=ctx.elapsed_ms(),
            )
            return response
        finally:
            request_context.reset_current(token)

    # The ordered checks. Each step raises SafeError to stop the request.
    def _run(self, event: Mapping[str, Any], request_id: str) -> Response:
        route = self._match(event)  # step 2
        headers = _headers(event)
        raw = _body_bytes(event)  # step 3: size before any parsing
        body = self._parse_body(route, raw, headers)  # steps 3-4
        query = self._query(route, event)
        credential = _session_credential(event, headers) if route.auth is not AuthMode.NONE else None
        self._check_origin(route, headers, credential is not None)  # step 5
        identity = self._resolve(route, credential)  # steps 6-7
        if route.rate_operation is not None:  # step 8
            assert self._limiter is not None and identity is not None
            self._limiter.check(identity.session_id, route.rate_operation)
        request = Request(
            request_id=request_id,
            route_key=route.route_key,
            method=route.method,
            path_params=_string_map(event.get("pathParameters")),
            query=query,
            body=body,
            identity=identity,
            credential=credential or None,
            headers=headers,
        )
        result = route.handler(request)  # step 9
        if not isinstance(result, Response):
            raise TypeError("handler must return a Response")
        return result

    def _match(self, event: Mapping[str, Any]) -> Route:
        route_key = event.get("routeKey")
        route = self._routes.get(route_key) if isinstance(route_key, str) else None
        if route is None or _http_method(event) not in (None, route.method):
            raise SafeError(ErrorCode.NOT_FOUND)
        if route.enabled is not None and not route.enabled():
            raise SafeError(ErrorCode.NOT_FOUND)
        return route

    @staticmethod
    def _parse_body(route: Route, raw: bytes | None, headers: Mapping[str, str]) -> dict[str, Any] | None:
        if raw is None:
            if route.body_fields is not None and route.body_required:
                raise _invalid("body", "A JSON object body is required.")
            return None
        if route.body_fields is None:
            raise _invalid("body", "This operation does not accept a request body.")
        if not _is_json_content_type(headers.get("content-type")):
            raise _invalid("Content-Type", "Must be application/json.")
        try:
            text = raw.decode("utf-8")
            parsed = json.loads(text, object_pairs_hook=_reject_duplicate_keys,
                                parse_constant=_reject_constant)
        except SafeError:
            raise
        except (UnicodeDecodeError, ValueError, RecursionError):
            raise _invalid("body", "Must be valid UTF-8 JSON.") from None
        if not isinstance(parsed, dict):
            raise _invalid("body", "Must be a JSON object.")
        unknown = [k for k in parsed if k not in route.body_fields]
        if unknown:
            raise _unknown_fields_error(unknown, "body")
        missing = sorted(route.required_fields - parsed.keys())
        if missing:
            raise SafeError(ErrorCode.VALIDATION_ERROR, fields={n: "Required." for n in missing})
        return parsed

    @staticmethod
    def _query(route: Route, event: Mapping[str, Any]) -> dict[str, str]:
        query = _string_map(event.get("queryStringParameters"))
        unknown = [k for k in query if k not in route.query_fields]
        if unknown:
            raise _unknown_fields_error(unknown, "query")
        return query

    def _check_origin(self, route: Route, headers: Mapping[str, str], has_cookie: bool) -> None:
        if not route.state_changing:
            return
        if not (route.check_origin or has_cookie or route.auth is AuthMode.REQUIRED):
            return
        if headers.get("origin") != self._origin:
            raise SafeError(ErrorCode.FORBIDDEN)

    def _resolve(self, route: Route, credential: str | None) -> Identity | None:
        if route.auth is AuthMode.NONE:
            return None
        assert self._identity is not None
        if route.auth is AuthMode.REQUIRED:
            if not credential:
                raise SafeError(ErrorCode.UNAUTHENTICATED)
            return self._identity.resolve(credential)
        if not credential:
            return None
        try:
            return self._identity.resolve(credential)
        except SafeError as exc:
            if exc.code in (ErrorCode.UNAUTHENTICATED, ErrorCode.FORBIDDEN):
                return None  # optional auth: an unusable session is anonymous
            raise

    @staticmethod
    def _serialize(request_id: str, response: Response) -> dict[str, Any]:
        if not isinstance(response.status, int) or not 200 <= response.status <= 399:
            raise ValueError("handlers return success statuses; errors are SafeErrors")
        headers: dict[str, str] = {}
        for name, value in dict(response.headers).items():
            if not isinstance(name, str) or not isinstance(value, str) or "\r" in value or "\n" in value:
                raise ValueError("invalid response header")
            headers[name] = value
        result: dict[str, Any] = {"statusCode": response.status}
        if response.body is not None:
            result["body"] = json.dumps(response.body, ensure_ascii=False, separators=(",", ":"),
                                        allow_nan=False)
            headers["Content-Type"] = JSON_CONTENT_TYPE
        headers.update(SECURITY_HEADERS)  # security headers cannot be overridden
        headers["X-Request-Id"] = request_id
        result["headers"] = headers
        if response.cookies:
            result["cookies"] = list(response.cookies)
        return result


# --------------------------------------------------------------------------- helpers


def _http_method(event: Mapping[str, Any]) -> str | None:
    rc = event.get("requestContext")
    http = rc.get("http") if isinstance(rc, Mapping) else None
    method = http.get("method") if isinstance(http, Mapping) else None
    return method.upper() if isinstance(method, str) and method.upper() in _ALLOWED_METHODS else None


def _headers(event: Mapping[str, Any]) -> dict[str, str]:
    raw = event.get("headers")
    if not isinstance(raw, Mapping):
        return {}
    return {k.lower(): v for k, v in raw.items() if isinstance(k, str) and isinstance(v, str)}


def _string_map(raw: object) -> dict[str, str]:
    if not isinstance(raw, Mapping):
        return {}
    return {k: v for k, v in raw.items() if isinstance(k, str) and isinstance(v, str)}


def _body_bytes(event: Mapping[str, Any]) -> bytes | None:
    """Return the body bytes, enforcing the 32 KiB limit before decoding/parsing."""
    body = event.get("body")
    if body is None or body == "":
        return None
    if not isinstance(body, str):
        raise _invalid("body", "Must be valid UTF-8 JSON.")
    if event.get("isBase64Encoded") is True:
        if len(body) > _MAX_BASE64_CHARS:
            raise SafeError(ErrorCode.PAYLOAD_TOO_LARGE)
        try:
            data = base64.b64decode(body, validate=True)
        except (binascii.Error, ValueError):
            raise _invalid("body", "Must be valid base64.") from None
    else:
        if len(body) > MAX_BODY_BYTES:  # every character is at least one UTF-8 byte
            raise SafeError(ErrorCode.PAYLOAD_TOO_LARGE)
        try:
            data = body.encode("utf-8")
        except UnicodeEncodeError:
            raise _invalid("body", "Must be valid UTF-8 JSON.") from None
    if len(data) > MAX_BODY_BYTES:
        raise SafeError(ErrorCode.PAYLOAD_TOO_LARGE)
    return data or None


def _is_json_content_type(value: str | None) -> bool:
    if not value:
        return False
    media, *params = (part.strip() for part in value.split(";"))
    if media.lower() != "application/json":
        return False
    for param in params:
        name, _, val = param.partition("=")
        if name.strip().lower() == "charset" and val.strip().strip('"').lower() not in ("utf-8", "utf8"):
            return False
    return True
