"""Input validators (design sections 4.3 and 7.3).

Each validator returns the normalized value or raises ``SafeError`` with code
``VALIDATION_ERROR`` and field guidance naming the offending field. Validators
never echo the rejected value back in the guidance.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from shared.errors import ErrorCode, SafeError

HANDLE_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{2,19}$")
# Bounded UUID-compatible public ID (8-4-4-4-12 hex), compared case-insensitively.
PUBLIC_ID_PATTERN = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
# RFC 3339 UTC timestamp with a literal Z suffix and optional fractional seconds.
TIMESTAMP_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$")

TITLE_MIN, TITLE_MAX = 3, 120
CONTENT_MIN, CONTENT_MAX = 1, 5_000
REASON_MIN, REASON_MAX = 10, 500
QUESTION_MIN, QUESTION_MAX = 1, 1_000
KEYWORD_MIN, KEYWORD_MAX = 2, 100
INTERNAL_ID_MAX = 128


class Board(StrEnum):
    TECH_TALK = "TECH_TALK"
    CLOUD_LAB = "CLOUD_LAB"
    AI_FRONTIER = "AI_FRONTIER"
    RETRO_CORNER = "RETRO_CORNER"
    COMMUNITY = "COMMUNITY"


@dataclass(frozen=True)
class PageLimit:
    default: int
    maximum: int


BOARDS_PAGE = PageLimit(default=20, maximum=50)
ROOTS_PAGE = PageLimit(default=20, maximum=50)
REPLIES_PAGE = PageLimit(default=50, maximum=100)
SEARCH_PAGE = PageLimit(default=20, maximum=50)
REPORTS_PAGE = PageLimit(default=20, maximum=50)


def invalid(field: str, guidance: str) -> SafeError:
    return SafeError(ErrorCode.VALIDATION_ERROR, fields={field: guidance})


def _require_str(value: Any, field: str) -> str:
    if not isinstance(value, str):
        raise invalid(field, "Must be a string.")
    return value


def _trimmed_length(value: Any, field: str, minimum: int, maximum: int) -> str:
    text = _require_str(value, field).strip()
    if not minimum <= len(text) <= maximum:
        raise invalid(field, f"Must be {minimum}-{maximum:,} characters after trimming.")
    return text


def validate_handle(value: Any, field: str = "handle") -> str:
    """Return the handle as entered (display form); see ``handle_key`` for comparison."""
    text = _require_str(value, field)
    if not HANDLE_PATTERN.fullmatch(text):
        raise invalid(
            field,
            "Use 3-20 characters: letters, digits, '_' or '-', starting with a letter or digit.",
        )
    return text


def handle_key(value: Any, field: str = "handle") -> str:
    """Case-insensitive comparison key for a valid handle."""
    return validate_handle(value, field).lower()


def validate_board(value: Any, field: str = "boardId") -> Board:
    text = _require_str(value, field)
    try:
        return Board(text)
    except ValueError:
        raise invalid(field, "Must be one of: " + ", ".join(b.value for b in Board) + ".") from None


def validate_title(value: Any, field: str = "title") -> str:
    return _trimmed_length(value, field, TITLE_MIN, TITLE_MAX)


def validate_content(value: Any, field: str = "content") -> str:
    return _trimmed_length(value, field, CONTENT_MIN, CONTENT_MAX)


def validate_report_reason(value: Any, field: str = "reason") -> str:
    return _trimmed_length(value, field, REASON_MIN, REASON_MAX)


def validate_question(value: Any, field: str = "question") -> str:
    return _trimmed_length(value, field, QUESTION_MIN, QUESTION_MAX)


def validate_keyword(value: Any, field: str = "q") -> str:
    return _trimmed_length(value, field, KEYWORD_MIN, KEYWORD_MAX)


def validate_public_id(value: Any, field: str = "postId") -> str:
    text = _require_str(value, field)
    if not PUBLIC_ID_PATTERN.fullmatch(text):
        raise invalid(field, "Must be a valid identifier.")
    return text.lower()


def validate_timestamp(value: Any, field: str) -> str:
    text = _require_str(value, field)
    if not TIMESTAMP_PATTERN.fullmatch(text):
        raise invalid(field, "Must be an RFC 3339 UTC timestamp ending in 'Z'.")
    return text


def validate_internal_id(value: Any, field: str) -> str:
    text = _require_str(value, field)
    if not 1 <= len(text) <= INTERNAL_ID_MAX or not text.isprintable() or text.strip() != text:
        raise invalid(field, "Must be a valid identifier.")
    return text


def validate_page_limit(value: Any, limits: PageLimit, field: str = "limit") -> int:
    """Accept None (default), an int, or a decimal-digit string from a query parameter."""
    if value is None:
        return limits.default
    if isinstance(value, bool):
        number = None
    elif isinstance(value, int):
        number = value
    elif isinstance(value, str) and value.isascii() and value.isdigit() and len(value) <= 4:
        number = int(value)
    else:
        number = None
    if number is None or not 1 <= number <= limits.maximum:
        raise invalid(field, f"Must be an integer from 1 to {limits.maximum}.")
    return number
