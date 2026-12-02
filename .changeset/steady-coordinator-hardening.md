---
"@cordn/coordinator": patch
"@cordn/server": patch
---

Harden coordinator delivery and admission after a full implementation review.

Single-group subscriptions now replay backlog; they delegate to the multi-group
path instead of registering a live-only queue. Backlog is streamed lazily
through the storage iterator and paced against the consumer, so a long catch-up
no longer materializes the whole history. Live records buffered during replay
are bounded; a subscription that falls too far behind is aborted so the client
reconnects from its last cursor instead of growing memory.

Idle rate-limit buckets are swept on a timer instead of on every request,
removing quadratic CPU work reachable with one fresh identity per request. A
server-wide inbound byte bucket bounds total MLS payload admission, which a
per-caller bucket cannot do when identities are free to create.

Key-package quota eviction now rejects before deleting anything, so a failed
publish (including a duplicate `kp_ref`) can no longer destroy an identity's
existing last-resort package. Stale TODO notes about the publication event were
removed; the signed event is already stored and returned verbatim.

`kp_list` reads listing metadata without decoding MLS bodies or parsing
publication events. Multi-group reads bound per-group results in SQLite as they
already did in memory, an unused per-group cursor field was removed, and the
duplicate `(group_id, cursor)` index was dropped in favor of the unique one.

Shutdown now releases subscribers, storage, and relay connections.
