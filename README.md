# Cordn

Minimal MLS delivery service coordinator and ContextVM server adapter implemented in TypeScript on top of [`ts-mls`](ts-mls/README.md).

[`cordn`](package.json) includes both protocol documentation and executable reference code:

- [`spec/00.md`](spec/00.md) defines the baseline coordinator and identity model.
- [`spec/01.md`](spec/01.md) defines the initial group metadata extension.
- [`spec/02.md`](spec/02.md) defines the Nostr-shaped application-message envelope model.
- [`packages/coordinator/src/`](packages/coordinator/src/) contains the reference coordinator implementation.
- [`packages/server/src/`](packages/server/src/) exposes that coordinator as a runnable ContextVM server.
- [`@cordn/cli`](packages/cli/) is the published persistent client for interactive, scripted, and filesystem-queue agent workflows, also importable from Node as a library (`openPersistentSession`).
- The same CLI and server flow is also used by the integration-style test coverage under [`packages/`](packages/).

## Coordinator delivery semantics

- Group message cursors are monotonic per group, not global across all groups.
- [`fetchGroupMessages({ groupId, afterCursor })`](packages/coordinator/src/coordinator.ts:160) interprets `afterCursor` relative to the specified group only.
- [`subscribeGroupMessages({ groupId, afterCursor })`](packages/coordinator/src/coordinator.ts:265) uses the same per-group cursor model, replaying backlog first and then keeping the stream open for live delivery.
- [`FetchManyGroupMessages`](packages/cli/src/coordinatorClient.ts:342) performs bounded catch-up for multiple groups while preserving independent per-group cursor semantics. The server supports opt-in count/byte-bounded pages with a self-contained `next` continuation; the CLI follows all pages transparently. Requests without `limit` retain the legacy complete-response behavior.
- The same opt-in page model covers `FetchManyGroupMessages`, `ListAvailableKeyPackages`, `FetchPendingWelcomes`, and `FetchManyPendingJoinRequests`. Cursors are opaque, so a page remains correct when the record behind an earlier cursor was consumed, removed, or retired. Every continuation retains the first page's high-water bound, so concurrent writes cannot extend that catch-up. `consumed` acks are retired before the first page is read, and the CLI splits ack backlogs larger than the per-request cap across several calls. `kp_list` additionally accepts an opt-in `search` filter of exact identities (hex pubkeys or npubs), applied before pagination and repeated in every continuation; bounded pages return newest first, while a legacy no-limit read keeps ascending order.
- [`SubscribeManyGroupMessages`](packages/cli/src/coordinatorClient.ts:371) opens one CEP-41 stream for multiple groups while preserving independent `afterCursor` semantics per group.
- Storage backends must preserve parity for this behavior, including [`InMemoryCoordinatorStorage`](packages/coordinator/src/storage/inMemoryStorage.ts:38) and [`SqliteCoordinatorStorage`](packages/coordinator/src/storage/sqliteStorage.ts:104).
- [`cordn`](package.json) supports last-resort MLS KeyPackages, deriving `isLastResort` from the KeyPackage extension rather than trusting an out-of-band publish flag.
- Stable-identity KeyPackage consumption prefers regular KeyPackages first and falls back to last-resort KeyPackages without consuming them.
- The CLI [`gen-kp`](packages/cli/src/replCommands.ts:188) command can generate and publish last-resort KeyPackages, and [`delete-kp`](packages/cli/src/replCommands.ts:205) can explicitly remove published KeyPackages.

Active clients should prefer a fetch-then-subscribe flow:

1. call [`FetchGroupMessages`](packages/cli/src/coordinatorClient.ts:258) for bounded catch-up
2. then call [`SubscribeGroupMessages`](packages/cli/src/coordinatorClient.ts:269) from the freshest known cursor for CEP-41 live delivery

Clients tracking many groups should use [`FetchManyGroupMessages`](packages/cli/src/coordinatorClient.ts:342) for bounded catch-up before opening [`SubscribeManyGroupMessages`](packages/cli/src/coordinatorClient.ts:390). The key-package, welcome, and join-request reads follow the same transparent pagination model. The stream emits the same group-message records as the single-group subscription, including `gid`, so clients should demultiplex by group and advance each local cursor independently. Subscription records are newline-delimited JSON; CEP-41 chunks may split or coalesce those records, and the SDK alone handles transport chunk sizing.

The reference client logic in [`packages/cli/src/`](packages/cli/src/) is intentionally opinionated about synchronization strategy:

- fetch backlog first, then open the live subscription
- feed both fetch and live stream records through one shared ingestion pipeline
- reconcile self-authored echoed ciphertext by identity instead of reprocessing it through MLS
- finalize pending local epoch operations only after the matching inbound commit is observed

These rules are documented in more detail in [`packages/cli/README.md`](packages/cli/README.md).

## Install the CLI

```bash
npm install --global @cordn/cli
cordn --version
cordn docs quickstart
```

A fresh client defaults to coordinator `92753cbe63e943d0c4a0c61d745437892af6e98f179ce04a7a863aad4e00b1a5` through `wss://relay.contextvm.org`, `wss://relay2.contextvm.org`, and `wss://relay.primal.net`. Override these with `--server-pubkey` and `--relay`.

The package bundles offline quickstart, command reference, agent, daemon, queue, and security documentation through `cordn docs`.

## Run the server locally

Start the runnable entrypoint:

```bash
pnpm run dev
```

Runtime configuration is loaded from [`.env.example`](.env.example) keys using the `CORDN_` prefix, including `CORDN_SERVER_PRIVATE_KEY`, `CORDN_RELAY_URLS`, `CORDN_STORAGE_BACKEND`, and `CORDN_SQLITE_PATH`.

Basic anti-abuse protection is enabled by default in [`packages/server/src/`](packages/server/src/) with a homogeneous token bucket keyed by injected client pubkey. Operators can tune it with `CORDN_RATE_LIMIT_ENABLED`, `CORDN_RATE_LIMIT_REFILL_PER_MINUTE`, `CORDN_RATE_LIMIT_BURST`, and `CORDN_RATE_LIMIT_IDLE_TTL_SECONDS`.

Because Nostr identities are free to create, the per-caller bucket alone cannot bound storage growth. A second, server-wide bucket meters inbound MLS payload bytes under `CORDN_MAX_INBOUND_BYTES_PER_MINUTE` (default 32 MiB) with `CORDN_MAX_INBOUND_BYTES_BURST` (default 8 MiB), and `CORDN_INBOUND_BYTE_LIMIT_ENABLED=false` turns it off.

Key package storage quotas are also configurable per stable identity. `CORDN_MAX_KEY_PACKAGES_PER_IDENTITY` limits the total number of published key packages per identity, and `CORDN_MAX_LAST_RESORT_KEY_PACKAGES_PER_IDENTITY` limits retained last-resort key packages. When the last-resort quota is reached, publishing a new last-resort key package replaces the oldest retained one instead of failing.

The runnable server enables both CEP-22 oversized transfer and CEP-41 open streams in [`connectServer()`](packages/server/src/coordinatorServer.ts:40). Reliable clients must support both profiles. The pagination and stream record-framing contracts are defined in [`spec/00.md`](spec/00.md).

## Deploy with Docker

The recommended deployment story is Docker, using the published container image from GitHub Container Registry:

```bash
docker pull ghcr.io/cordn-msg/cordn:latest
docker run --rm \
  -e CORDN_SERVER_PRIVATE_KEY=<your-64-hex-private-key> \
  ghcr.io/cordn-msg/cordn:latest
```

### Quick local test

The most minimal run is:

```bash
docker run --rm ghcr.io/cordn-msg/cordn:latest
```

That starts the bundled server entrypoint from [`dist/main.js`](dist/). If no `CORDN_SERVER_PRIVATE_KEY` is provided, the server generates a fresh key for that process only. Because this command is ephemeral and does not provide persistent key material, the generated key is not preserved across restarts.

For a repeatable local test, provide your own key explicitly:

```bash
docker run --rm \
  -e CORDN_SERVER_PRIVATE_KEY=<your-64-hex-private-key> \
  -e CORDN_ANNOUNCED=false \
  ghcr.io/cordn-msg/cordn:latest
```

By default, the container now uses in-memory storage through [`CORDN_STORAGE_BACKEND=memory`](Dockerfile:28). That keeps quick local runs simple and avoids creating SQLite state unless you opt into it.

### Persistent deployment

For a persistent deployment, switch the container to SQLite storage and mount `/data`:

```bash
docker run -d \
  --name cordn \
  --restart unless-stopped \
  -v cordn-data:/data \
  -e CORDN_SERVER_PRIVATE_KEY=<your-64-hex-private-key> \
  -e CORDN_STORAGE_BACKEND=sqlite \
  -e CORDN_SQLITE_PATH=/data/cordn.sqlite \
  -e CORDN_RELAY_URLS=wss://relay.contextvm.org \
  -e CORDN_ANNOUNCED=true \
  -e CORDN_SERVER_NAME=cordn-server \
  ghcr.io/cordn-msg/cordn:latest
```

Recommended minimum environment variables:

- `CORDN_SERVER_PRIVATE_KEY`: required server signing key
- `CORDN_RELAY_URLS`: comma-separated relay list
- `CORDN_ANNOUNCED`: set to `true` for a publicly announced server
- `CORDN_SERVER_NAME`: optional human-readable name

Useful persistence and runtime defaults from [`Dockerfile`](Dockerfile):

- [`CORDN_STORAGE_BACKEND=memory`](Dockerfile:28)
- [`VOLUME ["/data"]`](Dockerfile:43)

For persistent deployments, override storage with `CORDN_STORAGE_BACKEND=sqlite` and set `CORDN_SQLITE_PATH=/data/cordn.sqlite`.

### Example with additional abuse-protection tuning

```bash
docker run -d \
  --name cordn \
  --restart unless-stopped \
  -v cordn-data:/data \
  -e CORDN_SERVER_PRIVATE_KEY=<your-64-hex-private-key> \
  -e CORDN_STORAGE_BACKEND=sqlite \
  -e CORDN_SQLITE_PATH=/data/cordn.sqlite \
  -e CORDN_ANNOUNCED=true \
  -e CORDN_RATE_LIMIT_REFILL_PER_MINUTE=250 \
  -e CORDN_RATE_LIMIT_BURST=80 \
  -e CORDN_MAX_KEY_PACKAGES_PER_IDENTITY=50 \
  -e CORDN_MAX_LAST_RESORT_KEY_PACKAGES_PER_IDENTITY=1 \
  ghcr.io/cordn-msg/cordn:latest
```

### Updating the deployment

To update to the newest published image:

```bash
docker pull ghcr.io/cordn-msg/cordn:latest
docker stop cordn && docker rm cordn
docker run -d \
  --name cordn \
  --restart unless-stopped \
  -v cordn-data:/data \
  -e CORDN_SERVER_PRIVATE_KEY=<your-64-hex-private-key> \
  -e CORDN_STORAGE_BACKEND=sqlite \
  -e CORDN_SQLITE_PATH=/data/cordn.sqlite \
  -e CORDN_ANNOUNCED=true \
  ghcr.io/cordn-msg/cordn:latest
```
