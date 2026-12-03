"""Lazy, overridable dependency composition for the Lambda handler groups.

Nothing here touches AWS at import time. ``get_dependencies()`` builds the
production graph once per cold start (configuration, DynamoDB repository,
cached secret provider, clock, logger) and reuses it on warm invocations. A
failed build is not cached, so the next invocation retries.

Tests and local runs call ``set_dependencies(Dependencies(...))`` with an
``InMemoryRepository`` and a ``FakeSecretProvider``; ``reset_dependencies()``
returns to the lazy production path. Each handler module keeps its pipeline
keyed on the ``Dependencies`` object, so an override takes effect immediately.

Cursor keyring (design 5.3, 14.3): the cursor signing secret is either a plain
string of at least 32 UTF-8 bytes, or JSON ``{"activeKid": "...", "keys":
{"<kid>": "<key>"}}`` for rotation. For the plain form the ``kid`` is derived
from a hash of the key, so replacing the secret makes old cursors fail safely
with ``INVALID_CURSOR``. The secret is read through the provider on each use
(the production provider caches it for a bounded time), so no key material is
held in module state beyond the provider cache.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, TypeVar

from shared import request_context
from shared.clock import Clock, SystemClock
from shared.config import AppConfig, load_config
from shared.cursors import CursorKeyring
from shared.errors import ErrorCode, SafeError, to_safe_error
from shared.logging import StructuredLogger
from shared.secrets import SecretProvider, SecretUnavailableError, SecretValue

T = TypeVar("T")


def keyring_from_secret(value: SecretValue) -> CursorKeyring:
    """Build a ``CursorKeyring`` from the cursor signing secret. Raises ValueError."""
    raw = value.reveal()
    stripped = raw.strip()
    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
        except json.JSONDecodeError:
            raise ValueError("malformed keyring secret") from None
        if not isinstance(parsed, dict) or not isinstance(parsed.get("keys"), dict):
            raise ValueError("malformed keyring secret")
        keys: dict[str, bytes] = {}
        for kid, key in parsed["keys"].items():
            if not isinstance(key, str):
                raise ValueError("malformed keyring secret")
            keys[kid] = key.encode("utf-8")
        return CursorKeyring(parsed.get("activeKid"), keys)  # validates kid and key length
    key = raw.encode("utf-8")
    kid = "k" + hashlib.sha256(key).hexdigest()[:12]
    return CursorKeyring(kid, {kid: key})


@dataclass
class Dependencies:
    """Everything a handler group needs. ``repository`` implements the P0 ports."""

    config: AppConfig
    repository: Any
    secrets: SecretProvider
    clock: Clock = field(default_factory=SystemClock)
    logger: StructuredLogger = field(default_factory=StructuredLogger)
    version: str | None = None
    region: str | None = None
    # Sysop live-model seam: an ``agents.strands_adapter.AgentFactory``. None uses the
    # Strands/Bedrock factory; tests inject a scripted agent.
    sysop_agent_factory: Any = None
    # Model-verification seam: ``(region) -> bedrock control-plane client``. None uses
    # ``handlers.maintenance.bedrock_control_client``; tests inject a fake client.
    bedrock_client_factory: Any = None

    def keyring(self) -> CursorKeyring:
        """Current cursor keyring, or ``DEPENDENCY_UNAVAILABLE`` (503)."""
        try:
            value = self.secrets.get_secret(self.config.cursor_signing_key_parameter)
            return keyring_from_secret(value)
        except (SecretUnavailableError, ValueError, TypeError):
            self.logger.warning("cursor.keyring.unavailable", reasonCategory="secret_unavailable")
            raise SafeError(ErrorCode.DEPENDENCY_UNAVAILABLE) from None


def identity_service(deps: Dependencies) -> Any:
    from services.identity import IdentityService

    return IdentityService.from_config(deps.config, deps.repository, deps.secrets,
                                       clock=deps.clock, logger=deps.logger)


def rate_limiter(deps: Dependencies) -> Any:
    from services.rate_limit import RateLimiter

    return RateLimiter(deps.repository, clock=deps.clock,
                       moderation_enabled=deps.config.features.moderation_enabled)


def build_default_dependencies(environ: Mapping[str, str] | None = None) -> Dependencies:
    """Production graph. Creates the boto3 client here, never at import time."""
    from services.status import version_from_env
    from shared.secrets import default_secret_provider

    env = os.environ if environ is None else environ
    config = load_config(env)
    region = (env.get("AWS_REGION") or env.get("AWS_DEFAULT_REGION") or "").strip() or None

    import boto3  # noqa: PLC0415 - deliberately lazy

    from repositories.dynamo import DynamoTable, create_dynamo_repository

    client = boto3.client("dynamodb", region_name=region) if region else boto3.client("dynamodb")
    return Dependencies(
        config=config,
        repository=create_dynamo_repository(DynamoTable(client, config.table_name)),
        secrets=default_secret_provider(region=region),
        version=version_from_env(env),
        region=region,
    )


_lock = threading.Lock()
_deps: Dependencies | None = None
_factory: Callable[[], Dependencies] = build_default_dependencies


def get_dependencies() -> Dependencies:
    global _deps
    with _lock:
        if _deps is None:
            _deps = _factory()  # an exception leaves _deps unset so the next call retries
        return _deps


def set_dependencies(deps: Dependencies) -> None:
    """Override the graph (tests, local mode)."""
    global _deps
    with _lock:
        _deps = deps


def reset_dependencies() -> None:
    global _deps
    with _lock:
        _deps = None


class PipelineCache:
    """One pipeline per ``Dependencies`` object, built on first use."""

    def __init__(self, build: Callable[[Dependencies], T]) -> None:
        self._build = build
        self._lock = threading.Lock()
        self._key: Dependencies | None = None
        self._value: Any = None

    def get(self, deps: Dependencies) -> Any:
        with self._lock:
            if self._key is not deps:
                self._value = self._build(deps)
                self._key = deps
            return self._value


def http_entry(cache: PipelineCache) -> Callable[[Mapping[str, Any], object], dict[str, Any]]:
    """Lambda entry point for an HTTP handler group.

    A composition failure (invalid configuration, client construction) returns
    a safe 503 with a request ID instead of crashing the runtime.
    """

    def handler(event: Mapping[str, Any], context: object = None) -> dict[str, Any]:
        try:
            pipeline = cache.get(get_dependencies())
        except Exception as exc:
            ctx = request_context.context_from_event(event if isinstance(event, Mapping) else {})
            StructuredLogger().error("handler.composition_failed", reasonCategory="configuration")
            safe = to_safe_error(exc)
            if safe.code is not ErrorCode.DEPENDENCY_UNAVAILABLE:
                safe = SafeError(ErrorCode.DEPENDENCY_UNAVAILABLE)
            return safe.to_response(ctx.request_id)
        return pipeline(event, context)

    return handler
