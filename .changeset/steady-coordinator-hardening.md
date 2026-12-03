---
"@cordn/coordinator": patch
"@cordn/server": patch
---

Harden coordinator delivery and admission after a full implementation review.

Single-group subscriptions now replay backlog; they delegate to the multi-group
path instead of registering a live-only queue. Backlog is streamed lazily
through the storage iterator and paced against the consumer, so a long catch-up
no longer materializes the whole history. A subscription's unread bytes are
bounded for backup and live delivery alike; a subscriber that stops reading is
aborted and unregistered, so the client reconnects from its last cursor instead
of the server buffering on its behalf.

Idle rate-limit buckets are swept on a timer instead of on every request,
removing quadratic CPU work reachable with one fresh identity per request. A
server-wide inbound byte bucket bounds total MLS payload admission, which a
per-caller bucket cannot do when identities are free to create.

Key-package quota eviction now plans and rejects before writing, and inserts the
replacement before deleting what it replaces, so no failed publish can destroy
an identity's existing last-resort package. A zero last-resort limit no longer
exempts those packages from the total quota. Stale TODO notes about the
publication event were removed; the signed event is already stored and returned
verbatim.

`kp_list` reads listing metadata without decoding MLS bodies or parsing
publication events. Multi-group reads bound per-group results in SQLite as they
already did in memory, an unused per-group cursor field was removed, and the
duplicate `(group_id, cursor)` index was dropped in favor of the unique one.

Shutdown now releases subscribers, storage, and relay connections, and the
adapter's close is awaited so replay iterators finish before storage closes.
