# @cordn/server

## 0.6.4

### Patch Changes

- Updated dependencies [4699416]
  - @cordn/core@0.9.0
  - @cordn/coordinator@0.6.3

## 0.6.3

### Patch Changes

- 3ef500e: Return bounded `kp_list` pages newest-first, so a client that asks for the latest key packages gets the ones people can actually be invited with. Legacy no-limit responses keep their ascending storage order, and descending continuations page downward from the last returned sequence.
- Updated dependencies [3ef500e]
  - @cordn/coordinator@0.6.2

## 0.6.2

### Patch Changes

- Deploy `@noble/hashes` with the server image.

  `@cordn/core` began importing it for pubkey normalization, but the runtime image
  ships only the server's own production dependencies. Workspace hoisting hid the
  gap locally, so the published image crash-looped on
  `Cannot find package '@noble/hashes'` before it could open storage. The
  dependency is now declared, and `pnpm run build` fails when the bundle imports a
  package the server does not deploy.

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
- Updated dependencies [ca0a9d7]
  - @cordn/core@0.8.0
  - @cordn/coordinator@0.6.1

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
  - @cordn/coordinator@0.6.0

## 0.5.9

### Patch Changes

- a2a4e86: Bump `@contextvm/sdk` to `^0.14.4`, which splits CEP-41 chunks against the complete published event and refuses permanently oversized events instead of retrying forever. Also align `zod` on `^4.6.7` so the workspace resolves a single `@contextvm/mcp-sdk` instance.
- ade2008: Fragment oversized CEP-41 group-message records before relay publication and reassemble newline-delimited records in the CLI. Backlog replay and live delivery now tolerate single MLS messages larger than strfry's 128 KiB WebSocket frame limit, while legacy complete-record chunks remain accepted.

## 0.5.8

### Patch Changes

- 11f3b58: Bump `@contextvm/sdk` to 0.14.2 across cli, server and test-utils. The transport now de-duplicates plaintext requests by event id as well: a request carried by N relays is processed (and stored) once in both transport modes, fixing the duplicate-cursor "generation in the past" failures for the default `disabled` mode. Same-second byte-identical repeats are dropped by design (no nonce); recovery is caller-driven — see `packages/cli/docs/SECURITY.md`.
  - @cordn/coordinator@0.5.5

## 0.5.7

### Patch Changes

- Absorb open-stream abort failures after session teardown and bump `@contextvm/sdk` to 0.14.1, which fixes the fatal `unhandledRejection` in the server-side `OpenStreamWriter` keepalive path (process exit 1, ~every 9h under load). The `stream.abort` override now logs a warning instead of letting the rejection escape when the transport already evicted the client session.

## 0.5.6

### Patch Changes

- Fix the Docker runtime image for the pnpm-workspace layout: install workspace member manifests before the frozen-lockfile install, produce the runtime node_modules with `pnpm deploy --filter=@cordn/server`, and declare `better-sqlite3` and `@scure/base` as server dependencies (the external-packages bundle imports them via inlined workspace code). Move `onlyBuiltDependencies` to `pnpm-workspace.yaml` so pnpm ≥10.17 actually builds the native sqlite binding again.

## 0.5.5

### Patch Changes

- Updated dependencies [7eb87bf]
  - @cordn/core@0.5.6
  - @cordn/coordinator@0.5.5

## 0.5.4

### Patch Changes

- 1c76cbb: Publish the CLI as the `cordn` npm executable with hosted coordinator defaults and bundled offline documentation. Add encrypted persistent state, non-interactive commands, and a daemon writer with file-based queues. Make queued Welcome identifiers unique and exact StoreWelcome retries idempotent for reusable last-resort KeyPackages.
- Updated dependencies [1c76cbb]
  - @cordn/coordinator@0.5.4

## 0.5.3

### Patch Changes

- Updated dependencies [cdfbced]
  - @cordn/core@0.5.4
  - @cordn/coordinator@0.5.3

## 0.5.2

### Patch Changes

- Updated dependencies
  - @cordn/core@0.5.2
  - @cordn/coordinator@0.5.2
