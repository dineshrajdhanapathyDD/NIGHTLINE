"""Signed opaque pagination cursors (design section 5.3).

Wire format (version 1), base64url without padding over::

    version (1 byte = 0x01) | kid length (1 byte) | kid (ASCII)
    | zlib-compressed canonical JSON body | HMAC-SHA256 tag (32 bytes)

The tag covers every preceding byte. The JSON body holds the cursor kind,
scope, optional sort direction, optional query hash, optional expiry, and a
caller-supplied abstract ``position``. Repositories translate their storage
keys into that position; this module refuses positions that look like table
names, index names, query expressions, or raw DynamoDB key structures.

Signing keys are supplied by callers (loaded from Secrets Manager or SSM);
nothing secret lives here. Keys are rotated with a ``kid``: a cursor signed
with a kid that is no longer in the keyring fails as ``INVALID_CURSOR`` and
the client restarts from the first page.

Every decode failure raises ``SafeError(INVALID_CURSOR)`` with no detail.
Encode-time misuse by server code raises ``ValueError``/``CursorTooLarge``.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import re
import zlib
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, Mapping

from shared.clock import Clock, SystemClock, to_epoch_ms
from shared.errors import ErrorCode, SafeError

CURSOR_VERSION = 1
MAX_CURSOR_LENGTH = 4096  # encoded characters; search snapshots must fit (design 5.3)
MIN_KEY_BYTES = 32
TAG_BYTES = 32
MAX_DECOMPRESSED_BYTES = 16384
MAX_POSITION_DEPTH = 6

_KID = re.compile(r"\A[A-Za-z0-9_-]{1,32}\Z")
_LABEL = re.compile(r"\A[A-Za-z0-9_.:/#=-]{1,200}\Z")
_DIRECTIONS = frozenset({"asc", "desc"})

# Keys that would leak storage internals (compared case-insensitively).
_FORBIDDEN_KEYS = frozenset(
    k.lower()
    for k in (
        "TableName", "IndexName", "LastEvaluatedKey", "ExclusiveStartKey",
        "KeyConditionExpression", "FilterExpression", "ProjectionExpression",
        "ExpressionAttributeNames", "ExpressionAttributeValues",
        "PK", "SK", "GSI1PK", "GSI1SK", "GSI2PK", "GSI2SK", "GSI3PK", "GSI3SK",
    )
)
# DynamoDB AttributeValue type descriptors, e.g. {"S": "..."}.
_ATTRIBUTE_VALUE_TYPES = frozenset({"S", "N", "B", "SS", "NS", "BS", "M", "L", "NULL", "BOOL"})


class CursorTooLarge(ValueError):
    """The encoded cursor would exceed MAX_CURSOR_LENGTH; reduce the payload."""


def _invalid() -> SafeError:
    return SafeError(ErrorCode.INVALID_CURSOR)


@dataclass(frozen=True)
class CursorKeyring:
    """Signing keys by kid. ``active_kid`` signs; every listed kid verifies."""

    active_kid: str
    keys: Mapping[str, bytes]

    def __post_init__(self) -> None:
        if not self.keys:
            raise ValueError("keyring requires at least one key")
        for kid, key in self.keys.items():
            if not isinstance(kid, str) or not _KID.match(kid):
                raise ValueError("kid must be 1-32 characters of [A-Za-z0-9_-]")
            if not isinstance(key, (bytes, bytearray)) or len(key) < MIN_KEY_BYTES:
                raise ValueError(f"signing keys must be at least {MIN_KEY_BYTES} bytes")
        if self.active_kid not in self.keys:
            raise ValueError("active_kid must be present in keys")
        # Freeze a private copy so later caller mutation cannot change the ring.
        object.__setattr__(self, "keys", {k: bytes(v) for k, v in self.keys.items()})

    def __repr__(self) -> str:  # never expose key material
        return f"CursorKeyring(active_kid={self.active_kid!r}, kids={sorted(self.keys)!r})"


@dataclass(frozen=True)
class CursorScope:
    """What a cursor is valid for. Every field must match exactly on decode.

    ``kind`` names the cursor family (``board``, ``thread``, ``search``...),
    ``scope`` the route/resource (for example ``board:<boardId>``),
    ``query_hash`` the hash of normalized query + filters (see ``query_hash``).
    """

    kind: str
    scope: str
    query_hash: str | None = None
    direction: str | None = None

    def __post_init__(self) -> None:
        for name in ("kind", "scope"):
            value = getattr(self, name)
            if not isinstance(value, str) or not _LABEL.match(value):
                raise ValueError(f"{name} must be a short printable label")
        if self.query_hash is not None and (
            not isinstance(self.query_hash, str) or not _LABEL.match(self.query_hash)
        ):
            raise ValueError("query_hash must be a short printable label")
        if self.direction is not None and self.direction not in _DIRECTIONS:
            raise ValueError("direction must be 'asc' or 'desc'")


def query_hash(*parts: str) -> str:
    """Stable hash of normalized query components (query text, board filter...).

    Components are length-prefixed so ("ab", "c") and ("a", "bc") differ.
    """
    digest = hashlib.sha256()
    for part in parts:
        encoded = part.encode("utf-8")
        digest.update(len(encoded).to_bytes(4, "big"))
        digest.update(encoded)
    return digest.hexdigest()[:32]


def _check_position(value: Any, depth: int = 0) -> None:
    if depth > MAX_POSITION_DEPTH:
        raise ValueError("cursor position is nested too deeply")
    if value is None or isinstance(value, (bool, int, str)):
        return
    if isinstance(value, float):
        raise ValueError("cursor position must not contain floats")
    if isinstance(value, (list, tuple)):
        for item in value:
            _check_position(item, depth + 1)
        return
    if isinstance(value, Mapping):
        if len(value) == 1 and next(iter(value)) in _ATTRIBUTE_VALUE_TYPES:
            raise ValueError("cursor position must not contain DynamoDB AttributeValues")
        for key, item in value.items():
            if not isinstance(key, str):
                raise ValueError("cursor position keys must be strings")
            if key.lower() in _FORBIDDEN_KEYS:
                raise ValueError(f"cursor position must not contain storage field {key!r}")
            _check_position(item, depth + 1)
        return
    raise ValueError(f"unsupported cursor position type: {type(value).__name__}")


def _b64encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


_B64URL = re.compile(r"\A[A-Za-z0-9_-]+\Z")


def _b64decode(text: str) -> bytes:
    if not _B64URL.match(text) or len(text) % 4 == 1:
        raise ValueError("not base64url")
    raw = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    if _b64encode(raw) != text:  # reject non-canonical trailing bits
        raise ValueError("non-canonical base64url")
    return raw


def encode_cursor(
    position: Any,
    scope: CursorScope,
    keyring: CursorKeyring,
    *,
    ttl: timedelta | None = None,
    clock: Clock | None = None,
) -> str:
    """Sign and encode an abstract position for ``scope``.

    Raises ``ValueError`` for disallowed positions and ``CursorTooLarge`` when
    the result would exceed ``MAX_CURSOR_LENGTH``.
    """
    _check_position(position)
    body: dict[str, Any] = {"k": scope.kind, "s": scope.scope, "p": position}
    if scope.query_hash is not None:
        body["q"] = scope.query_hash
    if scope.direction is not None:
        body["d"] = scope.direction
    if ttl is not None:
        if ttl <= timedelta(0):
            raise ValueError("ttl must be positive")
        now = (clock or SystemClock()).now()
        body["e"] = to_epoch_ms(now + ttl)
    serialized = json.dumps(body, separators=(",", ":"), sort_keys=True, ensure_ascii=False).encode("utf-8")
    if len(serialized) > MAX_DECOMPRESSED_BYTES:
        raise CursorTooLarge("cursor body exceeds the decompressed size limit")
    kid = keyring.active_kid.encode("ascii")
    signed = bytes([CURSOR_VERSION, len(kid)]) + kid + zlib.compress(serialized, 9)
    tag = hmac.new(keyring.keys[keyring.active_kid], signed, hashlib.sha256).digest()
    token = _b64encode(signed + tag)
    if len(token) > MAX_CURSOR_LENGTH:
        raise CursorTooLarge(f"encoded cursor is {len(token)} characters; limit is {MAX_CURSOR_LENGTH}")
    return token


def decode_cursor(
    token: object,
    scope: CursorScope,
    keyring: CursorKeyring,
    *,
    clock: Clock | None = None,
) -> Any:
    """Verify ``token`` for ``scope`` and return its position.

    Any failure (malformed, oversized, unsupported version, unknown kid, bad
    signature, wrong kind/scope/query/direction, expired) raises
    ``SafeError(INVALID_CURSOR)``.
    """
    if not isinstance(token, str) or not token or len(token) > MAX_CURSOR_LENGTH:
        raise _invalid()
    try:
        raw = _b64decode(token)
    except (ValueError, binascii.Error):
        raise _invalid() from None
    if len(raw) < 2 + 1 + TAG_BYTES or raw[0] != CURSOR_VERSION:
        raise _invalid()
    kid_len = raw[1]
    header_end = 2 + kid_len
    if kid_len == 0 or len(raw) <= header_end + TAG_BYTES:
        raise _invalid()
    try:
        kid = raw[2:header_end].decode("ascii")
    except UnicodeDecodeError:
        raise _invalid() from None
    key = keyring.keys.get(kid)
    if key is None:
        raise _invalid()
    signed, tag = raw[:-TAG_BYTES], raw[-TAG_BYTES:]
    expected = hmac.new(key, signed, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, tag):
        raise _invalid()
    # Authenticated from here on; still bound the work done.
    try:
        inflater = zlib.decompressobj()
        serialized = inflater.decompress(signed[header_end:], MAX_DECOMPRESSED_BYTES)
        if inflater.unconsumed_tail or not inflater.eof:
            raise ValueError("cursor body too large or truncated")
        body = json.loads(serialized.decode("utf-8"))
    except (zlib.error, ValueError, UnicodeDecodeError):
        raise _invalid() from None
    if not isinstance(body, dict) or "p" not in body:
        raise _invalid()
    if (
        body.get("k") != scope.kind
        or body.get("s") != scope.scope
        or body.get("q") != scope.query_hash
        or body.get("d") != scope.direction
    ):
        raise _invalid()
    expires = body.get("e")
    if expires is not None:
        if not isinstance(expires, int) or isinstance(expires, bool):
            raise _invalid()
        if to_epoch_ms((clock or SystemClock()).now()) >= expires:
            raise _invalid()
    return body["p"]
