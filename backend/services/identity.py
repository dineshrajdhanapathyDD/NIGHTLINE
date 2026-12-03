"""IdentityService: guest and configured demo sessions (design section 9).

Credential format (9.1): ``<sessionId>.<secret>`` where ``sessionId`` is 16
random bytes and ``secret`` is 32 random bytes, each base64url without padding.
That is 384 bits from ``secrets.token_bytes``. Only
``HMAC-SHA-256(pepper, sessionIdBytes || secretBytes)`` is stored; the pepper
comes from the secret provider. The session ID is a lookup key, not proof.

Authority rules:

* Every guest session gets the ``guest`` role. Client ``role``, ``userId``,
  ``claims`` and any other unknown member are ignored.
* Demo access requires the master switch, the mode switch for the mapped role,
  exact case-insensitive allowlist membership and a server-side role mapping.
  The privileged role additionally requires the deployment credential read
  through the ``SecretProvider`` and compared in constant time.
* Every demo failure raises the same ``DEMO_ACCESS_DENIED`` Safe_Error. Only a
  non-sensitive ``reasonCategory`` goes to the restricted log.
* Resolution re-reads the session and user, checks expiry and status, and uses
  the current server role and demo configuration (``roleAtIssue`` is diagnostic).
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import secrets as _random
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any, Callable, Mapping

from models.validation import HANDLE_PATTERN
from repositories.ports import (
    ConditionFailedError,
    ConditionReason,
    HandleReservation,
    SessionRecord,
    SessionRepository,
    UserRecord,
)
from shared.clock import Clock, SystemClock, format_timestamp, parse_timestamp
from shared.config import (
    DEMO_ROLES,
    MAX_SESSION_TTL_SECONDS,
    PRIVILEGED_DEMO_ROLES,
    AppConfig,
    DemoConfig,
)
from shared.errors import ErrorCode, SafeError
from shared.ids import new_public_id
from shared.logging import StructuredLogger
from shared.secrets import SecretProvider, SecretUnavailableError, SecretValue

SESSION_COOKIE_NAME = "__Host-nightline_session"
SESSION_ID_BYTES = 16
SESSION_SECRET_BYTES = 32
CREDENTIAL_BITS = (SESSION_ID_BYTES + SESSION_SECRET_BYTES) * 8  # 384
_ID_CHARS = 22  # base64url length of 16 bytes without padding
_SECRET_CHARS = 43  # base64url length of 32 bytes without padding
CREDENTIAL_LENGTH = _ID_CHARS + 1 + _SECRET_CHARS
MIN_PEPPER_BYTES = 32
MAX_DEMO_CREDENTIAL_CHARS = 1_024

ROLES = frozenset({"guest", "member", "moderator"})
ACCOUNT_TYPES = frozenset({"guest", "demo"})
ACTIVE = "active"

_HANDLE_GUIDANCE = "Use 3-20 characters: letters, digits, '_' or '-', starting with a letter or digit."
_TAKEN_GUIDANCE = "That handle is in use. Choose a different handle."


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _unb64(text: str, expected_len: int) -> bytes | None:
    try:
        raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    except (binascii.Error, ValueError):
        return None
    if len(raw) != expected_len or _b64(raw) != text:  # canonical encoding only
        return None
    return raw


@dataclass(frozen=True)
class IssuedSession:
    """A newly created session. ``credential`` goes only into the cookie."""

    credential: str = field(repr=False)
    handle: str
    role: str
    expires_at: str
    max_age_seconds: int

    def public(self) -> dict[str, str]:
        return {"handle": self.handle, "role": self.role, "expiresAt": self.expires_at}


@dataclass(frozen=True)
class Identity:
    """Server-resolved identity for one request. Internal: never serialize as-is."""

    user_id: str = field(repr=False)
    session_id: str = field(repr=False)
    handle: str
    role: str
    expires_at: str

    @property
    def is_moderator(self) -> bool:
        return self.role == "moderator"

    def public(self) -> dict[str, str]:
        return {"handle": self.handle, "role": self.role, "expiresAt": self.expires_at}


class _DemoDenied(Exception):
    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__(reason)


def _unauthenticated() -> SafeError:
    return SafeError(ErrorCode.UNAUTHENTICATED)


def _dependency() -> SafeError:
    return SafeError(ErrorCode.DEPENDENCY_UNAVAILABLE)


def _digest(value: bytes) -> bytes:
    return hashlib.sha256(value).digest()


class IdentityService:
    def __init__(
        self,
        repository: SessionRepository,
        secret_provider: SecretProvider,
        *,
        pepper_parameter: str,
        demo: DemoConfig = DemoConfig(),
        session_ttl_seconds: int = 43_200,
        clock: Clock | None = None,
        random_bytes: Callable[[int], bytes] = _random.token_bytes,
        logger: StructuredLogger | None = None,
    ) -> None:
        if not 1 <= session_ttl_seconds <= MAX_SESSION_TTL_SECONDS:
            raise ValueError("session TTL must be between 1 second and 24 hours")
        if not pepper_parameter:
            raise ValueError("pepper parameter name is required")
        self._repo = repository
        self._secrets = secret_provider
        self._pepper_parameter = pepper_parameter
        self._demo = demo
        self._ttl = session_ttl_seconds
        self._clock = clock or SystemClock()
        self._random = random_bytes
        self._log = logger or StructuredLogger()

    @classmethod
    def from_config(cls, config: AppConfig, repository: SessionRepository,
                    secret_provider: SecretProvider, **kwargs: Any) -> "IdentityService":
        return cls(repository, secret_provider,
                   pepper_parameter=config.session_hash_pepper_parameter,
                   demo=config.demo, session_ttl_seconds=config.session_ttl_seconds, **kwargs)

    def __repr__(self) -> str:
        return "IdentityService()"

    # ------------------------------------------------------------------ create

    def create_session(self, body: Mapping[str, Any]) -> IssuedSession:
        """Create a guest or demo session from a parsed request body.

        Only ``handle``, ``accountType`` and (demo only) ``demoCredential`` are
        read. ``role``, ``userId``, ``claims`` and all other members are ignored.
        """
        if not isinstance(body, Mapping):
            raise SafeError(ErrorCode.VALIDATION_ERROR, fields={"body": "Must be a JSON object."})
        account_type = body.get("accountType", "guest")
        if account_type not in ACCOUNT_TYPES:
            raise SafeError(ErrorCode.VALIDATION_ERROR,
                            fields={"accountType": "Use 'guest' or 'demo'."})
        if account_type == "demo":
            return self._create_demo(body.get("handle"), body.get("demoCredential"))
        return self._create_guest(body.get("handle"))

    def _create_guest(self, raw_handle: Any) -> IssuedSession:
        if not isinstance(raw_handle, str) or not HANDLE_PATTERN.fullmatch(raw_handle):
            raise SafeError(ErrorCode.HANDLE_UNAVAILABLE, status=400,
                            fields={"handle": _HANDLE_GUIDANCE})
        handle = raw_handle
        key = handle.lower()
        if key in self._demo_handles():
            # Static demo handles are never claimable by a guest (requirement 2.3).
            raise SafeError(ErrorCode.HANDLE_UNAVAILABLE, status=409, fields={"handle": _TAKEN_GUIDANCE})
        try:
            pepper = self._pepper()
        except SecretUnavailableError:
            self._log.warning("session.create.failed", reasonCategory="pepper_unavailable")
            raise _dependency() from None
        try:
            return self._issue(handle, "guest", "guest", pepper)
        except ConditionFailedError as exc:
            if exc.reason is ConditionReason.HANDLE_RESERVED:
                raise SafeError(ErrorCode.HANDLE_UNAVAILABLE, status=409,
                                fields={"handle": _TAKEN_GUIDANCE}) from None
            raise _dependency() from None

    def _demo_handles(self) -> frozenset[str]:
        # Lower-case keys; config stores case-folded handles, which equal lower() for HANDLE_RE.
        return frozenset(self._demo.allowlist) | frozenset(self._demo.role_map)

    def _create_demo(self, raw_handle: Any, raw_credential: Any) -> IssuedSession:
        try:
            handle, role = self._demo_policy(raw_handle, raw_credential)
            try:
                pepper = self._pepper()
            except SecretUnavailableError:
                raise _DemoDenied("pepper_unavailable") from None
            try:
                return self._issue(handle, role, "demo", pepper)
            except ConditionFailedError as exc:
                raise _DemoDenied(
                    "handle_in_use" if exc.reason is ConditionReason.HANDLE_RESERVED else "write_conflict"
                ) from None
        except _DemoDenied as denied:
            self._log.warning("session.demo.denied", reasonCategory=denied.reason)
            raise SafeError(ErrorCode.DEMO_ACCESS_DENIED) from None

    def _demo_policy(self, raw_handle: Any, raw_credential: Any) -> tuple[str, str]:
        """Return ``(handle, role)`` or raise ``_DemoDenied`` with a reason category.

        Every path performs one constant-time digest comparison so that denial
        work does not depend on which condition failed.
        """
        candidate = raw_credential if isinstance(raw_credential, str) else ""
        candidate_digest = _digest(candidate[:MAX_DEMO_CREDENTIAL_CHARS].encode("utf-8", "replace"))
        compared = False

        def dummy_compare() -> None:
            nonlocal compared
            if not compared:
                hmac.compare_digest(candidate_digest, _digest(b"nightline-demo-dummy"))
                compared = True

        try:
            demo = self._demo
            if not demo.valid:
                raise _DemoDenied("invalid_config")
            if not demo.enabled:
                raise _DemoDenied("disabled")
            if not isinstance(raw_handle, str) or not HANDLE_PATTERN.fullmatch(raw_handle):
                raise _DemoDenied("not_allowlisted")
            key = raw_handle.casefold()
            if key not in demo.allowlist:
                raise _DemoDenied("not_allowlisted")
            role = demo.role_map.get(key)
            if role not in DEMO_ROLES:
                raise _DemoDenied("role_unmapped")
            if role in PRIVILEGED_DEMO_ROLES:
                if not demo.privileged_enabled:
                    raise _DemoDenied("mode_disabled")
                if not demo.credential_parameter:
                    raise _DemoDenied("credential_not_configured")
                if not candidate or len(candidate) > MAX_DEMO_CREDENTIAL_CHARS:
                    raise _DemoDenied("credential_missing")
                try:
                    expected = self._secrets.get_secret(demo.credential_parameter)
                except SecretUnavailableError:
                    raise _DemoDenied("provider_failure") from None
                except Exception:
                    raise _DemoDenied("provider_failure") from None
                if not isinstance(expected, SecretValue):
                    raise _DemoDenied("provider_failure")
                ok = hmac.compare_digest(candidate_digest, _digest(expected.reveal_bytes()))
                compared = True
                del expected
                if not ok:
                    raise _DemoDenied("credential_invalid")
            elif not demo.non_privileged_enabled:
                raise _DemoDenied("mode_disabled")
            return raw_handle, role
        finally:
            dummy_compare()

    # ------------------------------------------------------------------ issue

    def _pepper(self) -> bytes:
        value = self._secrets.get_secret(self._pepper_parameter)
        if not isinstance(value, SecretValue):
            raise SecretUnavailableError()
        raw = value.reveal_bytes()
        if len(raw) < MIN_PEPPER_BYTES:
            raise SecretUnavailableError()
        return raw

    @staticmethod
    def _hash(pepper: bytes, session_id_bytes: bytes, secret_bytes: bytes) -> str:
        return hmac.new(pepper, session_id_bytes + secret_bytes, hashlib.sha256).hexdigest()

    def _issue(self, handle: str, role: str, kind: str, pepper: bytes) -> IssuedSession:
        if role not in ROLES or (kind == "guest" and role != "guest"):
            raise ValueError("role is not permitted for this account type")
        id_bytes = self._random(SESSION_ID_BYTES)
        secret_bytes = self._random(SESSION_SECRET_BYTES)
        if len(id_bytes) != SESSION_ID_BYTES or len(secret_bytes) != SESSION_SECRET_BYTES:
            raise ValueError("random source returned the wrong length")
        session_id = _b64(id_bytes)
        credential = f"{session_id}.{_b64(secret_bytes)}"

        now_dt = self._clock.now()
        now = format_timestamp(now_dt)
        expires_at = format_timestamp(now_dt + timedelta(seconds=self._ttl))
        user_id = new_public_id(self._random)
        user = UserRecord(user_id=user_id, handle=handle, role=role, status=ACTIVE,
                          created_at=now, updated_at=now)
        reservation = HandleReservation(handle_lower=handle.lower(), kind=kind,
                                        owner_session_id=session_id, expires_at=expires_at)
        session = SessionRecord(session_id=session_id, user_id=user_id,
                                credential_hash=self._hash(pepper, id_bytes, secret_bytes),
                                created_at=now, expires_at=expires_at, role_at_issue=role)
        self._repo.create_session(user, reservation, session, now=now)
        self._log.info("session.created", outcome="created", mode=kind)
        return IssuedSession(credential=credential, handle=handle, role=role,
                             expires_at=expires_at, max_age_seconds=self._ttl)

    # ------------------------------------------------------------------ resolve

    @staticmethod
    def _parse(credential: Any) -> tuple[str, bytes, bytes] | None:
        if not isinstance(credential, str) or len(credential) != CREDENTIAL_LENGTH:
            return None
        sid, sep, secret = credential.partition(".")
        if sep != "." or len(sid) != _ID_CHARS or len(secret) != _SECRET_CHARS:
            return None
        id_bytes = _unb64(sid, SESSION_ID_BYTES)
        secret_bytes = _unb64(secret, SESSION_SECRET_BYTES)
        if id_bytes is None or secret_bytes is None:
            return None
        return sid, id_bytes, secret_bytes

    def resolve(self, credential: Any) -> Identity:
        """Resolve a cookie credential to the current server-side identity.

        Raises ``UNAUTHENTICATED`` (401) for a missing, malformed, unknown,
        expired, or mismatched credential, ``FORBIDDEN`` (403) for a disabled
        account, and ``DEPENDENCY_UNAVAILABLE`` when the pepper cannot be read.
        """
        parsed = self._parse(credential)
        if parsed is None:
            raise _unauthenticated()
        session_id, id_bytes, secret_bytes = parsed
        session = self._repo.get_session(session_id)
        now = format_timestamp(self._clock.now())
        if session is None or session.is_expired(now):
            raise _unauthenticated()
        try:
            pepper = self._pepper()
        except SecretUnavailableError:
            self._log.warning("session.resolve.failed", reasonCategory="pepper_unavailable")
            raise _dependency() from None
        if not hmac.compare_digest(self._hash(pepper, id_bytes, secret_bytes).encode("ascii"),
                                   session.credential_hash.encode("ascii", "replace")):
            raise _unauthenticated()
        # Defence in depth: a stored expiry beyond the 24 h maximum is invalid.
        try:
            lifetime = parse_timestamp(session.expires_at) - parse_timestamp(session.created_at)
        except ValueError:
            raise _unauthenticated() from None
        if lifetime > timedelta(seconds=MAX_SESSION_TTL_SECONDS):
            raise _unauthenticated()
        user = self._repo.get_user(session.user_id)
        if user is None:
            raise _unauthenticated()
        if user.status != ACTIVE:
            raise SafeError(ErrorCode.FORBIDDEN)
        role = self._current_role(user)
        if role is None:
            raise _unauthenticated()
        return Identity(user_id=user.user_id, session_id=session.session_id,
                        handle=user.handle, role=role, expires_at=session.expires_at)

    def _current_role(self, user: UserRecord) -> str | None:
        if user.role == "guest":
            return "guest"
        if user.role not in DEMO_ROLES:
            return None
        # Demo identities keep their role only while current configuration still grants it.
        return user.role if self._demo.role_for(user.handle) == user.role else None

    # ------------------------------------------------------------------ logout

    def logout(self, credential: Any) -> None:
        """Invalidate the current session and release its own handle reservation.

        A reservation now owned by a newer session is left untouched.
        """
        identity = self.resolve(credential)
        key = identity.handle.lower()
        reservation = self._repo.get_reservation(key)
        release = key if reservation is not None and reservation.owner_session_id == identity.session_id else None
        try:
            self._repo.delete_session(identity.session_id, user_id=identity.user_id, release_handle=release)
        except ConditionFailedError as exc:
            if exc.reason is not ConditionReason.NOT_OWNER or release is None:
                raise _dependency() from None
            # The reservation changed owner between read and delete: keep it.
            try:
                self._repo.delete_session(identity.session_id, user_id=identity.user_id)
            except ConditionFailedError:
                raise _dependency() from None
        self._log.info("session.logout", outcome="deleted")
