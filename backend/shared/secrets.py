"""Secret provider (design sections 2.2, 9.1, and 9.3).

Configuration holds secret *names* only. Values are read at runtime through a
``SecretProvider``:

* ``SsmSecureStringProvider`` reads an SSM SecureString with decryption.
* ``SecretsManagerProvider`` reads a Secrets Manager ``SecretString``.
* ``RoutingSecretProvider`` sends Secrets Manager ARNs to Secrets Manager and
  every other name to SSM.
* ``CachingSecretProvider`` keeps a value for a short, bounded time.
* ``FakeSecretProvider`` is an in-process provider for tests and local mode.

Safety rules: a ``SecretValue`` never shows its value in ``repr``/``str``;
``SecretUnavailableError`` has a fixed message, carries no cause, and never
includes the secret name or value; failures are never cached.
"""

from __future__ import annotations

import hmac
import threading
import time
from typing import Any, Callable, Mapping, Protocol, runtime_checkable

DEFAULT_CACHE_TTL_SECONDS = 300.0
MAX_CACHE_TTL_SECONDS = 900.0
MAX_SECRET_BYTES = 8_192
SECRETS_MANAGER_ARN_PREFIX = "arn:aws:secretsmanager:"


class SecretUnavailableError(Exception):
    """The secret could not be read. Deliberately carries no details."""

    def __init__(self) -> None:
        super().__init__("secret unavailable")


class SecretValue:
    """A secret string that does not reveal itself in repr, str, or format."""

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        if not isinstance(value, str) or not value:
            raise SecretUnavailableError()
        if len(value.encode("utf-8")) > MAX_SECRET_BYTES:
            raise SecretUnavailableError()
        self._value = value

    def reveal(self) -> str:
        return self._value

    def reveal_bytes(self) -> bytes:
        return self._value.encode("utf-8")

    def __repr__(self) -> str:
        return "SecretValue(<redacted>)"

    __str__ = __repr__

    def __format__(self, spec: str) -> str:
        return repr(self)

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, SecretValue):
            return NotImplemented
        return hmac.compare_digest(self.reveal_bytes(), other.reveal_bytes())

    def __hash__(self) -> int:  # pragma: no cover - not meant to be hashed by value
        return id(self)

    def __reduce__(self):  # refuse pickling, which would copy the value out
        raise TypeError("SecretValue cannot be pickled")


@runtime_checkable
class SecretProvider(Protocol):
    def get_secret(self, name: str) -> SecretValue:
        """Return the secret or raise ``SecretUnavailableError``."""
        ...


def _client(service: str, region: str | None) -> Any:
    import boto3  # imported lazily so tests and local mode never need AWS

    return boto3.client(service, region_name=region) if region else boto3.client(service)


class SsmSecureStringProvider:
    """Reads an SSM SecureString parameter with ``WithDecryption=True``."""

    def __init__(self, client: Any | None = None, *, region: str | None = None) -> None:
        self._client = client
        self._region = region
        self._lock = threading.Lock()

    def _ssm(self) -> Any:
        with self._lock:
            if self._client is None:
                self._client = _client("ssm", self._region)
            return self._client

    def get_secret(self, name: str) -> SecretValue:
        try:
            response = self._ssm().get_parameter(Name=name, WithDecryption=True)
            parameter = response["Parameter"]
            if parameter.get("Type") != "SecureString":
                raise SecretUnavailableError()
            value = parameter["Value"]
        except Exception:
            raise SecretUnavailableError() from None
        return SecretValue(value)

    def __repr__(self) -> str:
        return "SsmSecureStringProvider()"


class SecretsManagerProvider:
    """Reads ``SecretString`` from Secrets Manager (binary secrets are rejected)."""

    def __init__(self, client: Any | None = None, *, region: str | None = None) -> None:
        self._client = client
        self._region = region
        self._lock = threading.Lock()

    def _sm(self) -> Any:
        with self._lock:
            if self._client is None:
                self._client = _client("secretsmanager", self._region)
            return self._client

    def get_secret(self, name: str) -> SecretValue:
        try:
            value = self._sm().get_secret_value(SecretId=name)["SecretString"]
        except Exception:
            raise SecretUnavailableError() from None
        return SecretValue(value)

    def __repr__(self) -> str:
        return "SecretsManagerProvider()"


class RoutingSecretProvider:
    """Secrets Manager for ``arn:aws:secretsmanager:`` names, SSM otherwise."""

    def __init__(self, ssm: SecretProvider | None = None,
                 secrets_manager: SecretProvider | None = None) -> None:
        self._ssm = ssm or SsmSecureStringProvider()
        self._sm = secrets_manager or SecretsManagerProvider()

    def get_secret(self, name: str) -> SecretValue:
        if not isinstance(name, str) or not name:
            raise SecretUnavailableError()
        target = self._sm if name.startswith(SECRETS_MANAGER_ARN_PREFIX) else self._ssm
        return target.get_secret(name)

    def __repr__(self) -> str:
        return "RoutingSecretProvider()"


class CachingSecretProvider:
    """Caches successful reads for at most ``ttl_seconds`` (capped at 15 minutes)."""

    def __init__(self, inner: SecretProvider, *, ttl_seconds: float = DEFAULT_CACHE_TTL_SECONDS,
                 monotonic: Callable[[], float] = time.monotonic) -> None:
        if not 0 < ttl_seconds <= MAX_CACHE_TTL_SECONDS:
            raise ValueError("ttl_seconds must be in (0, 900]")
        self._inner = inner
        self._ttl = ttl_seconds
        self._monotonic = monotonic
        self._cache: dict[str, tuple[float, SecretValue]] = {}
        self._lock = threading.Lock()

    def get_secret(self, name: str) -> SecretValue:
        now = self._monotonic()
        with self._lock:
            hit = self._cache.get(name)
            if hit is not None and now < hit[0]:
                return hit[1]
        value = self._inner.get_secret(name)  # failures propagate and are not cached
        if not isinstance(value, SecretValue):
            raise SecretUnavailableError()
        with self._lock:
            self._cache[name] = (now + self._ttl, value)
        return value

    def clear(self) -> None:
        with self._lock:
            self._cache.clear()

    def __repr__(self) -> str:
        return "CachingSecretProvider()"


class FakeSecretProvider:
    """In-memory provider for tests and local mode. Never contacts AWS."""

    def __init__(self, values: Mapping[str, str] | None = None) -> None:
        self._values = dict(values or {})
        self.fail = False
        self.calls = 0

    def set(self, name: str, value: str) -> None:
        self._values[name] = value

    def remove(self, name: str) -> None:
        self._values.pop(name, None)

    def get_secret(self, name: str) -> SecretValue:
        self.calls += 1
        if self.fail or name not in self._values:
            raise SecretUnavailableError()
        return SecretValue(self._values[name])

    def __repr__(self) -> str:
        return f"FakeSecretProvider(names={len(self._values)})"


def default_secret_provider(*, region: str | None = None,
                            ttl_seconds: float = DEFAULT_CACHE_TTL_SECONDS) -> CachingSecretProvider:
    """Production provider: routed SSM/Secrets Manager reads behind a bounded cache."""
    return CachingSecretProvider(
        RoutingSecretProvider(SsmSecureStringProvider(region=region),
                              SecretsManagerProvider(region=region)),
        ttl_seconds=ttl_seconds,
    )
