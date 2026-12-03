"""Tests for shared.ids, shared.clock, and shared.cursors (task 2.2).

Covers requirements 6.6 and 16.6.
"""

from __future__ import annotations

import base64
import json
import os
import zlib
from datetime import datetime, timedelta, timezone

import pytest
from hypothesis import given
from hypothesis import strategies as st

from shared import cursors
from shared.clock import (
    TIMESTAMP_LENGTH,
    FixedClock,
    SystemClock,
    format_timestamp,
    from_epoch_ms,
    is_timestamp,
    parse_timestamp,
    to_epoch_ms,
)
from shared.cursors import (
    MAX_CURSOR_LENGTH,
    CursorKeyring,
    CursorScope,
    CursorTooLarge,
    decode_cursor,
    encode_cursor,
    query_hash,
)
from shared.errors import ErrorCode, SafeError
from shared.ids import id_from_bytes, id_to_bytes, is_public_id, new_public_id

KEY_A = b"a" * 32
KEY_B = b"b" * 32
RING = CursorKeyring("k1", {"k1": KEY_A})
BOARD = CursorScope("board", "board:5b2f6a1e-0000-4000-8000-000000000001", direction="desc")
T0 = datetime(2025, 1, 2, 3, 4, 5, 678000, tzinfo=timezone.utc)


def assert_invalid(token, scope=BOARD, ring=RING, clock=None):
    with pytest.raises(SafeError) as info:
        decode_cursor(token, scope, ring, clock=clock)
    assert info.value.code is ErrorCode.INVALID_CURSOR
    assert info.value.status == 400


def b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


# ---------------------------------------------------------------- IDs


def test_new_public_id_is_canonical_uuid_string():
    value = new_public_id()
    assert is_public_id(value) and len(value) == 36
    assert value != new_public_id()


def test_new_public_id_injectable_and_roundtrips_bytes():
    value = new_public_id(lambda n: bytes(range(n)))
    assert value == new_public_id(lambda n: bytes(range(n)))
    assert id_from_bytes(id_to_bytes(value)) == value


@pytest.mark.parametrize(
    "value",
    ["", "not-an-id", "5B2F6A1E-0000-4000-8000-000000000001", "{5b2f6a1e-0000-4000-8000-000000000001}",
     "5b2f6a1e000040008000000000000001", "5b2f6a1e-0000-4000-8000-0000000000011", None, 123],
)
def test_is_public_id_rejects_non_canonical(value):
    assert not is_public_id(value)


# ---------------------------------------------------------------- clock


def test_format_timestamp_fixed_width_and_utc():
    assert format_timestamp(T0) == "2025-01-02T03:04:05.678Z"
    plus_two = T0.astimezone(timezone(timedelta(hours=2)))
    assert format_timestamp(plus_two) == "2025-01-02T03:04:05.678Z"
    assert format_timestamp(T0.replace(microsecond=999999)) == "2025-01-02T03:04:05.999Z"
    assert format_timestamp(datetime(1, 1, 1, tzinfo=timezone.utc)) == "0001-01-01T00:00:00.000Z"


def test_format_timestamp_rejects_naive():
    with pytest.raises(ValueError):
        format_timestamp(datetime(2025, 1, 1))


@pytest.mark.parametrize(
    "value",
    ["2025-01-02T03:04:05Z", "2025-01-02T03:04:05.678+00:00", "2025-01-02 03:04:05.678Z",
     "2025-13-02T03:04:05.678Z", "2025-02-30T03:04:05.678Z", "2025-01-02T03:04:60.678Z",
     "2025-01-02T03:04:05.6789Z", "2025-01-02t03:04:05.678z", "", "0000-01-01T00:00:00.000Z"],
)
def test_parse_timestamp_strict(value):
    assert not is_timestamp(value)


def test_fixed_clock_is_injectable():
    clock = FixedClock(T0)
    assert clock.now() == T0
    clock.advance(minutes=15)
    assert clock.now() == T0 + timedelta(minutes=15)
    assert SystemClock().now().tzinfo is not None


timestamps = st.datetimes(
    min_value=datetime(1, 1, 1), max_value=datetime(9999, 12, 31, 23, 59, 59), timezones=st.just(timezone.utc)
)


@given(timestamps, timestamps)
def test_property_timestamps_fixed_width_roundtrip_and_ordered(a, b):
    """**Validates: Requirements 6.6** - lexical order matches chronological order."""
    fa, fb = format_timestamp(a), format_timestamp(b)
    assert len(fa) == len(fb) == TIMESTAMP_LENGTH
    assert parse_timestamp(fa) == a.replace(microsecond=a.microsecond // 1000 * 1000)
    ta, tb = parse_timestamp(fa), parse_timestamp(fb)
    assert (fa < fb) == (ta < tb)
    assert from_epoch_ms(to_epoch_ms(ta)) == ta


# ---------------------------------------------------------------- cursors

POSITION = {"createdAt": "2025-01-02T03:04:05.678Z", "postId": "5b2f6a1e-0000-4000-8000-000000000002"}


def test_cursor_roundtrip_and_opaque():
    token = encode_cursor(POSITION, BOARD, RING)
    assert decode_cursor(token, BOARD, RING) == POSITION
    assert set(token) <= set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
    assert "createdAt" not in token and KEY_A.decode() not in token


def test_cursor_signing_is_hmac_sha256_with_kid_and_version():
    raw = unb64(encode_cursor(POSITION, BOARD, RING))
    assert raw[0] == 1 and raw[2 : 2 + raw[1]] == b"k1"
    import hashlib
    import hmac as _hmac

    assert raw[-32:] == _hmac.new(KEY_A, raw[:-32], hashlib.sha256).digest()


def test_tampered_byte_fails():
    raw = bytearray(unb64(encode_cursor(POSITION, BOARD, RING)))
    for index in (0, 3, len(raw) // 2, len(raw) - 1):
        mutated = bytearray(raw)
        mutated[index] ^= 0x01
        assert_invalid(b64(bytes(mutated)))


def test_forged_body_with_wrong_key_fails():
    forged = encode_cursor(POSITION, BOARD, CursorKeyring("k1", {"k1": KEY_B}))
    assert_invalid(forged)


def test_rotation_old_kid_still_verifies_until_removed():
    old = encode_cursor(POSITION, BOARD, RING)
    rotated = CursorKeyring("k2", {"k1": KEY_A, "k2": KEY_B})
    assert decode_cursor(old, BOARD, rotated) == POSITION
    new = encode_cursor(POSITION, BOARD, rotated)
    assert unb64(new)[2:4] == b"k2"
    retired = CursorKeyring("k2", {"k2": KEY_B})
    assert decode_cursor(new, BOARD, retired) == POSITION
    assert_invalid(old, ring=retired)  # unknown kid


@pytest.mark.parametrize(
    "other",
    [
        CursorScope("thread", BOARD.scope, direction="desc"),
        CursorScope("board", "board:5b2f6a1e-0000-4000-8000-000000000009", direction="desc"),
        CursorScope("board", BOARD.scope, direction="asc"),
        CursorScope("board", BOARD.scope),
        CursorScope("board", BOARD.scope, query_hash=query_hash("x"), direction="desc"),
    ],
)
def test_wrong_scope_fails(other):
    assert_invalid(encode_cursor(POSITION, BOARD, RING), scope=other)


def test_query_hash_scoping():
    search = CursorScope("search", "search:all", query_hash=query_hash("night owl", "board:any"))
    token = encode_cursor({"offset": 20}, search, RING)
    assert decode_cursor(token, search, RING) == {"offset": 20}
    changed = CursorScope("search", "search:all", query_hash=query_hash("night", "owl board:any"))
    assert_invalid(token, scope=changed)


def test_expiry():
    clock = FixedClock(T0)
    token = encode_cursor(POSITION, BOARD, RING, ttl=timedelta(minutes=15), clock=clock)
    clock.advance(minutes=14, seconds=59)
    assert decode_cursor(token, BOARD, RING, clock=clock) == POSITION
    clock.advance(seconds=1)
    assert_invalid(token, clock=clock)


def _sign(signed: bytes, key: bytes = KEY_A) -> str:
    import hashlib
    import hmac as _hmac

    return b64(signed + _hmac.new(key, signed, hashlib.sha256).digest())


def test_unsupported_version_fails_even_if_signed():
    raw = unb64(encode_cursor(POSITION, BOARD, RING))
    assert_invalid(_sign(bytes([2]) + raw[1:-32]))


def test_signed_but_malformed_body_fails():
    header = bytes([1, 2]) + b"k1"
    assert_invalid(_sign(header + b"not zlib"))
    assert_invalid(_sign(header + zlib.compress(b"[1,2]")))
    assert_invalid(_sign(header + zlib.compress(json.dumps({"k": "board"}).encode())))
    bomb = zlib.compress(b"{" + b" " * 100_000 + b"}")
    assert_invalid(_sign(header + bomb))


@pytest.mark.parametrize(
    "token",
    ["", "!!!!", "a", "AA", "AAA=", "abc def", "x" * (MAX_CURSOR_LENGTH + 1), None, 42, b"bytes"],
)
def test_malformed_tokens_fail(token):
    assert_invalid(token)


def test_error_never_leaks_detail():
    with pytest.raises(SafeError) as info:
        decode_cursor("garbage", BOARD, RING)
    envelope = info.value.envelope("req-1")
    assert set(envelope["error"]) == {"code", "message", "requestId"}
    assert info.value.__cause__ is None


@pytest.mark.parametrize(
    "position",
    [
        {"TableName": "nightline-dev"},
        {"indexName": "GSI1"},
        {"LastEvaluatedKey": {"a": 1}},
        {"PK": "BOARD#1", "SK": "POST#2"},
        {"nested": {"pk": {"S": "BOARD#1"}}},
        {"KeyConditionExpression": "PK = :pk"},
        {"score": 1.5},
        {"obj": object()},
    ],
)
def test_encode_rejects_storage_internals(position):
    with pytest.raises(ValueError):
        encode_cursor(position, BOARD, RING)


def test_max_length_enforced_on_encode():
    big = {"blob": b64(os.urandom(4000))}
    with pytest.raises(CursorTooLarge):
        encode_cursor(big, BOARD, RING)


def test_search_snapshot_of_60_candidates_fits_4kb():
    candidates = [
        b64(id_to_bytes(new_public_id()) + bytes([i % 7]) + (1000 - i).to_bytes(2, "big") + os.urandom(6))
        for i in range(60)
    ]
    scope = CursorScope("search", "search:all", query_hash=query_hash("q", "*"))
    token = encode_cursor({"c": "".join(candidates), "o": 20}, scope, RING, ttl=timedelta(minutes=15))
    assert len(token) <= MAX_CURSOR_LENGTH
    assert decode_cursor(token, scope, RING)["o"] == 20


def test_keyring_validation_and_repr():
    with pytest.raises(ValueError):
        CursorKeyring("k1", {"k1": b"short"})
    with pytest.raises(ValueError):
        CursorKeyring("missing", {"k1": KEY_A})
    with pytest.raises(ValueError):
        CursorKeyring("bad kid!", {"bad kid!": KEY_A})
    assert KEY_A.decode() not in repr(RING)


json_scalars = st.one_of(st.none(), st.booleans(), st.integers(-(2**53), 2**53), st.text(max_size=20))
positions = st.recursive(
    json_scalars,
    lambda children: st.one_of(
        st.lists(children, max_size=4),
        st.dictionaries(st.text(alphabet="abcdefghxyz", min_size=3, max_size=8), children, max_size=4),
    ),
    max_leaves=12,
)


@given(positions)
def test_property_roundtrip(position):
    """**Validates: Requirements 6.6, 16.6** - valid cursors decode to their position."""
    token = encode_cursor(position, BOARD, RING)
    assert decode_cursor(token, BOARD, RING) == (json.loads(json.dumps(position)))


@given(positions, st.data())
def test_property_any_single_byte_change_is_rejected(position, data):
    """**Validates: Requirements 6.6, 16.6** - tampering always yields INVALID_CURSOR."""
    raw = bytearray(unb64(encode_cursor(position, BOARD, RING)))
    index = data.draw(st.integers(0, len(raw) - 1))
    flip = data.draw(st.integers(1, 255))
    raw[index] ^= flip
    assert_invalid(b64(bytes(raw)))
