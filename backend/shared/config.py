"""Backend configuration contract (design section 2.3).

The loader reads environment variables once and returns an immutable
``AppConfig``. Rules:

* Every feature flag defaults to ``False`` when absent or empty.
* ``BEDROCK_MODEL_ID`` has no default. Live AI is only *configured* when the
  flag is on and an identifier is supplied; otherwise Sysop uses fallback.
* The config holds secret parameter *names*, never secret values.
* ``ConfigError`` messages name the variable but never echo its value.
* Invalid demo configuration does not fail startup. It disables demo access so
  the handler returns the uniform ``DEMO_ACCESS_DENIED`` (requirement 2.8).
* Invalid AI configuration does not fail startup. Live AI stays unconfigured
  so the deterministic fallback keeps P0 operational (requirement 8.5).
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Mapping
from urllib.parse import urlsplit

ENVIRONMENTS = frozenset({"dev", "staging", "prod"})
DEFAULT_SESSION_TTL_SECONDS = 43_200
MAX_SESSION_TTL_SECONDS = 86_400
DEMO_ROLES = frozenset({"member", "moderator"})
PRIVILEGED_DEMO_ROLES = frozenset({"moderator"})

HANDLE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$")
TABLE_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,255}$")
PARAMETER_NAME_RE = re.compile(r"^[A-Za-z0-9_.\-/:+=@]{1,2048}$")
MODEL_ID_RE = re.compile(r"^[A-Za-z0-9._:/\-]{1,2048}$")
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "[::1]"})

_TRUE = frozenset({"true", "1"})
_FALSE = frozenset({"false", "0", ""})


class ConfigError(ValueError):
    """Invalid or missing configuration. The message never contains values."""

    def __init__(self, variable: str, problem: str) -> None:
        self.variable = variable
        self.problem = problem
        super().__init__(f"{variable}: {problem}")


def parse_bool(environ: Mapping[str, str], name: str) -> bool:
    raw = environ.get(name)
    if raw is None:
        return False
    value = raw.strip().lower()
    if value in _TRUE:
        return True
    if value in _FALSE:
        return False
    raise ConfigError(name, "must be 'true' or 'false'")


def _required(environ: Mapping[str, str], name: str) -> str:
    value = (environ.get(name) or "").strip()
    if not value:
        raise ConfigError(name, "is required")
    return value


def _optional(environ: Mapping[str, str], name: str) -> str | None:
    value = (environ.get(name) or "").strip()
    return value or None


def _parameter_name(environ: Mapping[str, str], name: str, *, required: bool) -> str | None:
    value = _required(environ, name) if required else _optional(environ, name)
    if value is not None and not PARAMETER_NAME_RE.fullmatch(value):
        raise ConfigError(name, "is not a valid parameter or secret name")
    return value


def validate_origin(value: str, env: str, name: str = "FRONTEND_ORIGIN") -> str:
    """Return the exact origin or raise. No wildcard, path, query, or credentials."""
    if value == "*" or "*" in value:
        raise ConfigError(name, "must be an exact origin, not a wildcard")
    try:
        parts = urlsplit(value)
        port = parts.port  # raises ValueError for a malformed port
    except ValueError:
        raise ConfigError(name, "is not a valid origin") from None
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ConfigError(name, "must use http or https with a host")
    if parts.path or parts.query or parts.fragment or "@" in parts.netloc:
        raise ConfigError(name, "must contain only scheme, host, and optional port")
    host = parts.netloc.rsplit(":", 1)[0] if port is not None else parts.netloc
    if parts.scheme == "http" and (env == "prod" or host.lower() not in LOCAL_HOSTS):
        raise ConfigError(name, "must use https outside local development")
    return value


@dataclass(frozen=True)
class DemoConfig:
    enabled: bool = False
    non_privileged_enabled: bool = False
    privileged_enabled: bool = False
    allowlist: frozenset[str] = frozenset()  # case-folded handles
    role_map: Mapping[str, str] = field(default_factory=lambda: MappingProxyType({}))
    credential_parameter: str | None = None
    valid: bool = True
    invalid_reason: str | None = None  # non-sensitive category for restricted logs

    def role_for(self, handle: str) -> str | None:
        """Server-side role for an allowlisted handle, or None if demo access is unavailable."""
        if not (self.enabled and self.valid):
            return None
        key = handle.casefold()
        if key not in self.allowlist:
            return None
        role = self.role_map.get(key)
        if role is None:
            return None
        if role in PRIVILEGED_DEMO_ROLES:
            return role if self.privileged_enabled and self.credential_parameter else None
        return role if self.non_privileged_enabled else None


def _invalid_demo(reason: str) -> DemoConfig:
    return DemoConfig(valid=False, invalid_reason=reason)


def load_demo_config(environ: Mapping[str, str]) -> DemoConfig:
    try:
        enabled = parse_bool(environ, "DEMO_AUTH_ENABLED")
        non_priv = parse_bool(environ, "DEMO_NON_PRIVILEGED_ENABLED")
        priv = parse_bool(environ, "DEMO_PRIVILEGED_ENABLED")
        credential_parameter = _parameter_name(environ, "DEMO_CREDENTIAL_PARAMETER", required=False)
    except ConfigError:
        return _invalid_demo("invalid_value")

    if not enabled:
        return DemoConfig()

    raw_allow = (environ.get("DEMO_HANDLE_ALLOWLIST") or "").strip()
    handles = [h.strip() for h in raw_allow.split(",") if h.strip()] if raw_allow else []
    if any(not HANDLE_RE.fullmatch(h) for h in handles):
        return _invalid_demo("invalid_allowlist")
    allowlist = frozenset(h.casefold() for h in handles)

    raw_map = (environ.get("DEMO_HANDLE_ROLE_MAP") or "").strip()
    try:
        parsed = json.loads(raw_map) if raw_map else {}
    except json.JSONDecodeError:
        return _invalid_demo("invalid_role_map")
    if not isinstance(parsed, dict):
        return _invalid_demo("invalid_role_map")
    role_map: dict[str, str] = {}
    for handle, role in parsed.items():
        if not isinstance(handle, str) or not HANDLE_RE.fullmatch(handle):
            return _invalid_demo("invalid_role_map")
        if role not in DEMO_ROLES:
            return _invalid_demo("invalid_role_map")
        key = handle.casefold()
        if key not in allowlist:
            return _invalid_demo("role_map_not_allowlisted")
        role_map[key] = role

    if priv and credential_parameter is None:
        return _invalid_demo("missing_credential_parameter")

    return DemoConfig(
        enabled=True,
        non_privileged_enabled=non_priv,
        privileged_enabled=priv,
        allowlist=allowlist,
        role_map=MappingProxyType(role_map),
        credential_parameter=credential_parameter,
    )


@dataclass(frozen=True)
class AiConfig:
    live_ai_enabled: bool = False
    bedrock_model_id: str | None = None
    verification_parameter: str | None = None
    unavailable_reason: str | None = None

    @property
    def live_ai_configured(self) -> bool:
        """True only when live AI is requested and an identifier is supplied.

        Runtime verification (``AI_VERIFICATION_PARAMETER``) is still required
        before reporting live AI as available.
        """
        return self.live_ai_enabled and self.bedrock_model_id is not None


def load_ai_config(environ: Mapping[str, str]) -> AiConfig:
    try:
        enabled = parse_bool(environ, "LIVE_AI_ENABLED")
    except ConfigError:
        return AiConfig(unavailable_reason="invalid_flag")
    model_id = _optional(environ, "BEDROCK_MODEL_ID")
    model_invalid = model_id is not None and not MODEL_ID_RE.fullmatch(model_id)
    if model_invalid:
        model_id = None
    try:
        verification = _parameter_name(environ, "AI_VERIFICATION_PARAMETER", required=False)
    except ConfigError:
        verification = None

    if not enabled:
        reason = "live_ai_disabled"
    elif model_invalid:
        reason = "invalid_model_identifier"
    elif model_id is None:
        reason = "model_identifier_not_configured"
    else:
        reason = None
    return AiConfig(
        live_ai_enabled=enabled,
        bedrock_model_id=model_id,
        verification_parameter=verification,
        unavailable_reason=reason,
    )


@dataclass(frozen=True)
class FeatureFlags:
    moderation_enabled: bool = False
    status_enabled: bool = False
    game_enabled: bool = False
    file_library_enabled: bool = False
    mcp_enabled: bool = False


def load_feature_flags(environ: Mapping[str, str]) -> FeatureFlags:
    return FeatureFlags(
        moderation_enabled=parse_bool(environ, "MODERATION_ENABLED"),
        status_enabled=parse_bool(environ, "STATUS_ENABLED"),
        game_enabled=parse_bool(environ, "GAME_ENABLED"),
        file_library_enabled=parse_bool(environ, "FILE_LIBRARY_ENABLED"),
        mcp_enabled=parse_bool(environ, "MCP_ENABLED"),
    )


@dataclass(frozen=True)
class AppConfig:
    env: str
    frontend_origin: str
    table_name: str
    session_hash_pepper_parameter: str
    cursor_signing_key_parameter: str
    session_ttl_seconds: int = DEFAULT_SESSION_TTL_SECONDS
    features: FeatureFlags = FeatureFlags()
    demo: DemoConfig = DemoConfig()
    ai: AiConfig = AiConfig()

    def safe_diagnostics(self) -> dict[str, object]:
        """Non-sensitive summary: no table name, parameter names, handles, or model ID."""
        return {
            "env": self.env,
            "sessionTtlSeconds": self.session_ttl_seconds,
            "moderationEnabled": self.features.moderation_enabled,
            "statusEnabled": self.features.status_enabled,
            "gameEnabled": self.features.game_enabled,
            "fileLibraryEnabled": self.features.file_library_enabled,
            "mcpEnabled": self.features.mcp_enabled,
            "demoEnabled": self.demo.enabled and self.demo.valid,
            "liveAiConfigured": self.ai.live_ai_configured,
        }


def _session_ttl(environ: Mapping[str, str]) -> int:
    raw = _optional(environ, "SESSION_TTL_SECONDS")
    if raw is None:
        return DEFAULT_SESSION_TTL_SECONDS
    if not raw.isdigit():
        raise ConfigError("SESSION_TTL_SECONDS", "must be a positive integer")
    value = int(raw)
    if not 1 <= value <= MAX_SESSION_TTL_SECONDS:
        raise ConfigError("SESSION_TTL_SECONDS", f"must be between 1 and {MAX_SESSION_TTL_SECONDS}")
    return value


def load_config(environ: Mapping[str, str] | None = None) -> AppConfig:
    """Validate and load backend configuration. Raises ``ConfigError`` on invalid core values."""
    environ = os.environ if environ is None else environ

    env = _required(environ, "NIGHTLINE_ENV")
    if env not in ENVIRONMENTS:
        raise ConfigError("NIGHTLINE_ENV", "must be one of dev, staging, prod")

    origin = validate_origin(_required(environ, "FRONTEND_ORIGIN"), env)

    table_name = _required(environ, "TABLE_NAME")
    if not TABLE_NAME_RE.fullmatch(table_name):
        raise ConfigError("TABLE_NAME", "is not a valid table name")

    return AppConfig(
        env=env,
        frontend_origin=origin,
        table_name=table_name,
        session_hash_pepper_parameter=_parameter_name(environ, "SESSION_HASH_PEPPER_PARAMETER", required=True),
        cursor_signing_key_parameter=_parameter_name(environ, "CURSOR_SIGNING_KEY_PARAMETER", required=True),
        session_ttl_seconds=_session_ttl(environ),
        features=load_feature_flags(environ),
        demo=load_demo_config(environ),
        ai=load_ai_config(environ),
    )
