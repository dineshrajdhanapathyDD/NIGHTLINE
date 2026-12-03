"""Public identifiers (design section 4.2).

Public IDs are opaque 128-bit random values rendered as canonical lowercase
UUID strings (36 characters, 8-4-4-4-12 hex). Only the canonical form is
accepted, so one ID has exactly one string representation in keys and URLs.
"""

from __future__ import annotations

import os
import re
import uuid
from typing import Callable

PUBLIC_ID_LENGTH = 36
PUBLIC_ID_BYTES = 16

_CANONICAL = re.compile(r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")


def new_public_id(random_bytes: Callable[[int], bytes] = os.urandom) -> str:
    """Return a new random 128-bit ID as a canonical UUID-compatible string.

    ``random_bytes`` is injectable for deterministic tests; production uses
    ``os.urandom``. The version/variant bits are set as for UUIDv4.
    """
    raw = random_bytes(PUBLIC_ID_BYTES)
    if len(raw) != PUBLIC_ID_BYTES:
        raise ValueError("random_bytes must return 16 bytes")
    return str(uuid.UUID(bytes=raw, version=4))


def is_public_id(value: object) -> bool:
    """True only for a canonical lowercase UUID-compatible string."""
    return isinstance(value, str) and _CANONICAL.match(value) is not None


def id_to_bytes(value: str) -> bytes:
    """Encode a canonical public ID as 16 bytes (for compact binary formats)."""
    if not is_public_id(value):
        raise ValueError("not a canonical public ID")
    return uuid.UUID(value).bytes


def id_from_bytes(raw: bytes) -> str:
    """Decode 16 bytes into a canonical public ID string."""
    if len(raw) != PUBLIC_ID_BYTES:
        raise ValueError("public ID must be 16 bytes")
    return str(uuid.UUID(bytes=bytes(raw)))
