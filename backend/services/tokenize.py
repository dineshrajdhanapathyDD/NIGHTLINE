"""Shared lexical analyzer for bounded search (design 5.1).

One analyzer is used for post indexing and for query text, by both the
in-memory and DynamoDB adapters:

1. Unicode NFKC, then casefold, then ASCII alphanumeric tokens ``[a-z0-9]+``.
2. Drop ``STOP_WORDS`` and tokens shorter than 2 or longer than 24 characters.
   The same rule applies to posts and queries, so an overlong query token is
   valid input that simply has no indexed representation.
3. Per post: count title and content frequencies separately and select at most
   24 unique tokens, first up to eight title tokens, then content tokens, each
   by descending frequency then lexical order.
4. Per query: keep the first three unique searchable tokens in query order;
   ``omitted`` reports that more searchable terms were dropped.

The index is lexical only: no stemming, typo tolerance, phrase ranking, or
semantic matching.

STOP_WORDS is the documented fixed English set. The local-mode copy in
``frontend/src/lib/local/search.ts`` must contain exactly the same words;
``STOP_WORDS_TEXT`` is the canonical sorted, space-separated form to compare.
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass

from repositories.ports import MAX_SEARCH_TERMS_PER_POST, SearchTerm

TOKEN_MIN_LENGTH = 2
TOKEN_MAX_LENGTH = 24
TITLE_TERMS_MAX = 8
QUERY_TERMS_MAX = 3

_TOKEN = re.compile(r"[a-z0-9]+")

STOP_WORDS: frozenset[str] = frozenset(
    "a an and are as at be but by for from has have i if in is it its of on or so "
    "that the their them then there these they this to was we were what when which "
    "who will with you your".split())

STOP_WORDS_TEXT = " ".join(sorted(STOP_WORDS))


def tokens(text: str | None) -> list[str]:
    """Searchable tokens of ``text`` in order of appearance (duplicates kept)."""
    if not text:
        return []
    normalized = unicodedata.normalize("NFKC", text).casefold()
    return [t for t in _TOKEN.findall(normalized)
            if TOKEN_MIN_LENGTH <= len(t) <= TOKEN_MAX_LENGTH and t not in STOP_WORDS]


def _ranked(counts: Counter[str]) -> list[str]:
    return sorted(counts, key=lambda t: (-counts[t], t))


def search_terms(title: str | None, content: str) -> list[SearchTerm]:
    """Select at most 24 unique terms for one post, title first (design 5.1 step 3)."""
    title_counts = Counter(tokens(title))
    content_counts = Counter(tokens(content))
    selected = _ranked(title_counts)[:TITLE_TERMS_MAX]
    chosen = set(selected)
    for token in _ranked(content_counts):
        if len(selected) >= MAX_SEARCH_TERMS_PER_POST:
            break
        if token not in chosen:
            selected.append(token)
            chosen.add(token)
    return [SearchTerm(t, title_counts[t], content_counts[t]) for t in selected]


@dataclass(frozen=True, slots=True)
class QueryTerms:
    terms: tuple[str, ...]  # at most three, unique, in query order
    omitted: bool           # more searchable terms existed than were used

    @property
    def is_empty(self) -> bool:
        return not self.terms


def query_terms(keyword: str) -> QueryTerms:
    """Normalize a search keyword with the indexing rules (design 5.1 step 5)."""
    unique = list(dict.fromkeys(tokens(keyword.strip())))
    return QueryTerms(tuple(unique[:QUERY_TERMS_MAX]), len(unique) > QUERY_TERMS_MAX)
