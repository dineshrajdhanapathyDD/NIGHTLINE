"""DynamoDB single-table adapter (design 4.2-4.6, 5.1-5.5).

``DynamoRepository`` implements the Session, Board, Post, Search, Status,
Idempotency, Rate, Maintenance, and P1 Moderation ports over one table whose name is injected.
Search token entries join the post transaction through the ``search_entries``
hook; ``create_dynamo_repository`` wires the real builder
(``search.search_entry_items``) and is what application code should use.

    client = boto3.client("dynamodb", region_name=config.region)
    repo = create_dynamo_repository(DynamoTable(client, config.table_name))
"""

from __future__ import annotations

from ..ports import WorkCounters
from .boards import DynamoBoardStore, DynamoMaintenanceStore
from .idempotency import DynamoIdempotencyStore
from .moderation import (
    GSI3PK,
    GSI3SK,
    REPORTS_BY_STATUS_INDEX,
    REPORTS_BY_STATUS_PROJECTION,
    DynamoModerationStore,
)
from .posts import DynamoPostStore, SearchEntryBuilder, no_search_entries
from .rates import DynamoRateStore
from .search import (
    SNAPSHOT_MAX,
    DynamoSearchStore,
    SearchPage,
    SearchReason,
    SnapshotSearch,
    search_entry_items,
    term_pk,
)
from .sessions import DynamoSessionStore
from .table import (
    BOARD_ROOTS_INDEX,
    THREAD_REPLIES_INDEX,
    TTL_ATTRIBUTE,
    DynamoTable,
    StorageUnavailableError,
    TransactItem,
)


class DynamoRepository(DynamoSessionStore, DynamoBoardStore, DynamoPostStore, DynamoSearchStore,
                       DynamoIdempotencyStore, DynamoRateStore, DynamoMaintenanceStore,
                       DynamoModerationStore):
    """All implemented ports over one ``DynamoTable``; ``work`` is shared.

    The P1 moderation methods are present on the adapter but only reachable
    through ``ModerationService`` when Moderation_Enabled is active.

    The constructor default writes no token entries (kept for focused tests);
    use ``create_dynamo_repository`` so posts are searchable from commit.
    """

    def __init__(self, table: DynamoTable,
                 search_entries: SearchEntryBuilder = no_search_entries) -> None:
        self._t = table
        self._search_entries = search_entries

    @property
    def work(self) -> WorkCounters:
        return self._t.work


def create_dynamo_repository(table: DynamoTable) -> DynamoRepository:
    """Repository that writes global and board token entries with each post."""
    return DynamoRepository(table, search_entries=search_entry_items)


__all__ = [
    "BOARD_ROOTS_INDEX",
    "GSI3PK",
    "GSI3SK",
    "REPORTS_BY_STATUS_INDEX",
    "REPORTS_BY_STATUS_PROJECTION",
    "DynamoModerationStore",
    "SNAPSHOT_MAX",
    "THREAD_REPLIES_INDEX",
    "TTL_ATTRIBUTE",
    "DynamoBoardStore",
    "DynamoIdempotencyStore",
    "DynamoMaintenanceStore",
    "DynamoPostStore",
    "DynamoRateStore",
    "DynamoRepository",
    "DynamoSearchStore",
    "DynamoSessionStore",
    "DynamoTable",
    "SearchEntryBuilder",
    "SearchPage",
    "SearchReason",
    "SnapshotSearch",
    "StorageUnavailableError",
    "TransactItem",
    "create_dynamo_repository",
    "no_search_entries",
    "search_entry_items",
    "term_pk",
]
