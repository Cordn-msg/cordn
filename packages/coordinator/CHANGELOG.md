# @cordn/coordinator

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
