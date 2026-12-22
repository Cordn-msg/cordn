# @cordn/coordinator

## 0.6.3

### Patch Changes

- Updated dependencies [4699416]
  - @cordn/core@0.9.0

## 0.6.2

### Patch Changes

- 3ef500e: Return bounded `kp_list` pages newest-first, so a client that asks for the latest key packages gets the ones people can actually be invited with. Legacy no-limit responses keep their ascending storage order, and descending continuations page downward from the last returned sequence.

## 0.6.1

### Patch Changes

- ca0a9d7: Harden coordinator delivery and admission after a full implementation review.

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

- Updated dependencies [1edfa68]
  - @cordn/core@0.8.0

## 0.6.0

### Minor Changes

- a9cd5ef: Bound coordinator reads and harden inbound requests.

  `msg_fetch_many`, `kp_list`, `welcome_take`, and `join_request_take_many` now
  share one opt-in page model: a positive `limit`, a count and encoded-byte
  budget, and a self-contained `next` continuation that clients echo back.
  Omitting `limit` keeps the legacy complete response, so existing callers see no
  change. Cursors are opaque coordinator insertion sequences (numeric
  `(gid, after)` for messages), which keeps a page correct when the record behind
  an earlier cursor was consumed, removed, or retired. Every continuation retains
  the first page's high-water bound, so concurrent writes cannot make catch-up
  unbounded. An individually oversized MLS record is returned alone rather than
  split or skipped.

  Storage gained lazy keyset reads in both backends, so a bounded page no longer
  materializes the rest of the queue. `consumed` acks are still retired before the
  first page is read, and the CLI now splits ack backlogs larger than the
  per-request cap across several calls while following all pages transparently.

  Inbound requests are bounded: pages, groups, acks and key-package removals per
  request (500 each), MLS payloads (1 MiB decoded), key packages (64 KiB decoded),
  and identifier lengths. Opaque continuation cursors sent without `limit` and
  duplicate group ids are rejected instead of silently ignored.

  Cordn no longer fragments stream records itself: it writes one
  newline-delimited record per CEP-41 write and leaves chunk sizing to the SDK.

### Patch Changes

- Updated dependencies [a9cd5ef]
  - @cordn/core@0.7.0

## 0.5.5

### Patch Changes

- Updated dependencies [7eb87bf]
  - @cordn/core@0.5.6

## 0.5.4

### Patch Changes

- 1c76cbb: Publish the CLI as the `cordn` npm executable with hosted coordinator defaults and bundled offline documentation. Add encrypted persistent state, non-interactive commands, and a daemon writer with file-based queues. Make queued Welcome identifiers unique and exact StoreWelcome retries idempotent for reusable last-resort KeyPackages.

## 0.5.3

### Patch Changes

- Updated dependencies [cdfbced]
  - @cordn/core@0.5.4

## 0.5.2

### Patch Changes

- Updated dependencies
  - @cordn/core@0.5.2
