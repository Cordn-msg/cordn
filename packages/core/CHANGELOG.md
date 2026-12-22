# @cordn/core

## 0.9.0

### Minor Changes

- 4699416: Remove the accidentally merged `coordinator_routing` trailing group-metadata field from `@cordn/core` (it belongs to the unmerged coordinator-handoff work). Group metadata is encoded in the legacy five-field v1 layout again, so older CLI and web decoders can read new groups; decoding still ignores unknown trailing fields, including groups written while the empty field was emitted.

## 0.8.0

### Minor Changes

- 1edfa68: Add an opt-in `search` filter to `kp_list`: request the key packages of up to 500 exact identities, as hex pubkeys or NIP-19 `npub`s. The filter is exact, applies before pagination, and every continuation repeats it, so a filtered catch-up can never widen into the full list. `search` without `limit` still returns every match. The `cordn` CLI's `available-kps` command accepts the identities as positional arguments.

## 0.7.0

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

## 0.6.0

### Minor Changes

- f1b1e9e: feat(core): one group-metadata codec and one normalization for every client

  The group metadata extension codec (spec/01.md §4) and its
  coordinator_routing trailing field move here from @cordn/cli and cordn-web's
  private copy, so the wire forms and normalization cannot drift apart again.
  Includes the trailing-field tolerance rule (spec/01.md §4),
  normalizePubkey/safeNormalizePubkey, the pure admin-policy helpers, and the
  coordinator-handoff §4.4/§14 routing-void predicate.

  Unified behaviors (were divergent copies): admin duplicates are rejected on
  encode after normalization and deduped on decode (a hostile Commit must not
  abort ingestion); a blank admin entry is rejected, never silently
  egalitarian; metadata capabilities now also advertise the app-data
  dictionary extension; the codec is browser-safe (no Buffer).

## 0.5.6

### Patch Changes

- 7eb87bf: Upgrade `@contextvm/sdk` to 0.13.17 across all workspace packages and unify zod at 4.6.5 so a single `@contextvm/mcp-sdk` instance is resolved (fixes `Client` type mismatch between the SDK transport and the CLI's MCP client).

## 0.5.5

### Patch Changes

- fix(core): drop Buffer from public codec, make @cordn/core browser-safe

  groupRef.ts and base64.ts used Node's `Buffer` global (hex decode/encode,
  concat, base64), so browser consumers without a Buffer polyfill threw
  `ReferenceError: Buffer is not defined` when calling `encodeGroupRef` /
  `decodeGroupRef` (or the base64 codec).

  Replace each `Buffer` call with a browser-safe helper from a dependency
  already in core — no new dependencies:
  - hex/concat: `bytesToHex` / `hexToBytes` / `concatBytes` from `@noble/hashes/utils.js`
  - base64: `base64` from `@scure/base`

  npm 0.5.4 carries the Buffer bug; this ships as 0.5.5. Verified: 299/299
  tests, zero `Buffer` in emitted dist, and a sim with `Buffer` removed
  from globalThis round-trips groupRef + base64 cleanly.

## 0.5.4

### Patch Changes

- cdfbced: fix(core): declare @noble deps, ship compiled dist, add MIT license

  Fixes a consumer crash: ts-mls imports @noble/hashes (sha2/hmac) and
  @noble/ciphers (aes) at runtime but declares them only as devDep/peer,
  so installs of @cordn/core got neither. Declare both as direct deps
  (pinned to ts-mls's 2.2.0 contract).

  Package hardening for the public release:
  - build ESM .js + .d.ts to dist/ via tsc; repoint main/types/exports
    so plain-Node/JS consumers work without a TS toolchain
  - sideEffects: false (source verified pure) -> tree-shakeable
  - files: ["dist"] -> no test files or source in the tarball
  - exports map, engines (>=20.12), description, repository/bugs/keywords
  - MIT license + LICENSE file + README

## 0.5.2

### Patch Changes

- feat(core): add bech32 cordn group reference codec

  Add encodeGroupRef/decodeGroupRef/isGroupRef for `cordn1…` group
  references: a bech32 (NIP-19-style TLV) encoding of a delivery gid
  plus optional coordinator pubkey and relay hints, giving group shares
  a checksummed, interoperable wire form instead of ad-hoc gid+URL pairs.
  - TLV mirrors NIP-19: type 0 gid (UTF-8), type 1 coordinator pubkey
    (32 bytes), type 2 relay (repeatable). Relays are only valid
    alongside a coordinator pubkey and are rejected otherwise; unknown
    TLV types are ignored for forward compatibility.
  - Symmetric encode/decode validation per spec/applications/group-ref.md.
  - Adds @scure/base; codec lives with the other leaf codecs in
    @cordn/core and is exported from the barrel.
  - 27 tests, including three golden vectors cross-validated against an
    independent @scure/base TLV assembly.

  Also corrects the group-ref spec's gid cap from 256 to 255 bytes: the
  1-byte TLV length field carries at most 255, so 256 was unencodable.
  The decode-side length check is dropped as unreachable (any gid in a
  well-framed TLV entry is ≤255 by construction).
