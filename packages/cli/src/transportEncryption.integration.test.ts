import { afterEach, describe, expect, test } from "vitest";
import type { Filter, NostrEvent } from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import { generateSecretKey } from "nostr-tools/pure";
import { PrivateKeySigner, type RelayHandler } from "@contextvm/sdk";

import { connectServer } from "@cordn/server";
import { MockRelayHub } from "@cordn/test-utils";
import { encodeBase64 } from "@cordn/core";
import { cordnClient, type TransportEncryption } from "./coordinatorClient.ts";
import { CliSession } from "./session.ts";
import { openPersistentSession } from "./persistentSession.ts";

const PLAINTEXT_KIND = 25910;
const EPHEMERAL_GIFT_WRAP_KIND = 21059;

/**
 * What a coordinator subscribed to several relays sees: every event once per
 * relay. The relay pool forwards all copies by design and leaves dedupe to
 * the transport.
 */
function fanOut(inner: RelayHandler, copies: number): RelayHandler {
  return {
    connect: () => inner.connect(),
    disconnect: (relayUrls?: string[]) => inner.disconnect(relayUrls),
    publish: (event: NostrEvent) => inner.publish(event),
    subscribe: (
      filters: Filter[],
      onEvent: (event: NostrEvent) => void,
      onEose?: () => void,
    ) =>
      inner.subscribe(
        filters,
        (event) => {
          for (let i = 0; i < copies; i += 1) onEvent(event);
        },
        onEose,
      ),
    unsubscribe: () => inner.unsubscribe(),
    getRelayUrls: () => inner.getRelayUrls(),
  } as RelayHandler;
}

describe("coordinator transport encryption", () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  async function setup(transportEncryption?: TransportEncryption) {
    const relayHub = new MockRelayHub();
    const serverSigner = new PrivateKeySigner();
    const serverPubkey = await serverSigner.getPublicKey();
    const server = await connectServer({
      signer: serverSigner,
      relayHandler: fanOut(relayHub.createRelayHandler(), 2),
    });
    cleanups.push(() => server.transport.close());
    const client = new cordnClient({
      privateKey: bytesToHex(generateSecretKey()),
      serverPubkey,
      relayHandler: relayHub.createRelayHandler(),
      transportEncryption,
    });
    cleanups.push(() => client.disconnect());
    return { relayHub, serverPubkey, server, client };
  }

  const clientKinds = (relayHub: MockRelayHub, serverPubkey: string) =>
    new Set(
      relayHub
        .getEvents()
        .filter((event) => event.pubkey !== serverPubkey)
        .map((event) => event.kind),
    );

  // @contextvm/sdk >= 0.14.2 de-duplicates plaintext events by id as well,
  // so a request relayed by N relays is stored once in both transport modes.
  test("by default a request relayed twice is stored once", async () => {
    const { relayHub, serverPubkey, client } = await setup();
    const posted = await client.PostGroupMessage({
      gid: "g",
      msg_64: encodeBase64(new Uint8Array([1, 2, 3])),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const stored = await client.FetchManyGroupMessages({
      groups: [{ gid: posted.gid }],
    });

    expect(clientKinds(relayHub, serverPubkey)).toEqual(
      new Set([PLAINTEXT_KIND]),
    );
    expect(stored.messages).toHaveLength(1);
    expect(stored.messages[0]?.cursor).toBe(posted.cursor);
  });

  test("transparently follows bounded group-message pages", async () => {
    const { client } = await setup();
    for (let index = 0; index < 5; index += 1) {
      await client.PostGroupMessage({
        gid: "paged",
        msg_64: encodeBase64(Uint8Array.from([index + 1])),
      });
    }

    const stored = await client.FetchManyGroupMessages({
      groups: [{ gid: "paged" }],
      limit: 2,
    });
    expect(stored.messages.map((message) => message.cursor)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(stored.next).toBeUndefined();
  });

  test("catches up 8,107 records across the default 500-record pages", async () => {
    const { server, client } = await setup();
    for (let cursor = 1; cursor <= 8_107; cursor += 1) {
      server.coordinator.postGroupMessage({
        groupId: "production-sized-backlog",
        opaqueMessage: Uint8Array.from([cursor % 256]),
      });
    }

    const stored = await client.FetchManyGroupMessages({
      groups: [{ gid: "production-sized-backlog" }],
    });

    expect(stored.messages).toHaveLength(8_107);
    expect(stored.messages[0]?.cursor).toBe(1);
    expect(stored.messages.at(-1)?.cursor).toBe(8_107);
    expect(
      stored.messages.every((message, index) => message.cursor === index + 1),
    ).toBe(true);
    expect(stored.next).toBeUndefined();
  });

  test("splits large welcome ack backlogs into bounded requests", async () => {
    const { server, client } = await setup();
    const consumedLengths: number[] = [];
    const fetchWelcomes = server.adapter.fetchPendingWelcomes.bind(
      server.adapter,
    );
    server.adapter.fetchPendingWelcomes = (input, extra) => {
      consumedLengths.push(input.consumed?.length ?? 0);
      return fetchWelcomes(input, extra);
    };

    const consumed = Array.from({ length: 501 }, (_, index) => ({
      kp_ref: `kp-ref-${index}`,
      at: index + 1,
    }));
    const result = await client.FetchPendingWelcomes({ consumed });

    expect(result.welcomes).toEqual([]);
    // Every ack was delivered, none exceeded the per-request bound.
    expect(consumedLengths).toEqual([500, 1]);
  });

  test("safely retries ack batches after a post-commit response failure", async () => {
    const { server, client } = await setup();
    const consumedLengths: number[] = [];
    let calls = 0;
    const fetchWelcomes = server.adapter.fetchPendingWelcomes.bind(
      server.adapter,
    );
    server.adapter.fetchPendingWelcomes = (input, extra) => {
      consumedLengths.push(input.consumed?.length ?? 0);
      const result = fetchWelcomes(input, extra);
      calls += 1;
      if (calls === 2) throw new Error("injected response failure");
      return result;
    };
    const consumed = Array.from({ length: 501 }, (_, index) => ({
      kp_ref: `kp-ref-${index}`,
      at: index + 1,
    }));

    await expect(client.FetchPendingWelcomes({ consumed })).rejects.toThrow();
    await expect(
      client.FetchPendingWelcomes({ consumed }),
    ).resolves.toMatchObject({ welcomes: [] });
    expect(consumedLengths).toEqual([500, 1, 500, 1]);
  });

  test("splits large join-request ack backlogs and follows group pages", async () => {
    const { server, client } = await setup();
    const consumedLengths: number[] = [];
    const limits: Array<number | undefined> = [];
    const fetchJoinRequests = server.adapter.fetchManyPendingJoinRequests.bind(
      server.adapter,
    );
    server.adapter.fetchManyPendingJoinRequests = (input) => {
      consumedLengths.push(input.consumed?.length ?? 0);
      limits.push(input.limit);
      return fetchJoinRequests(input);
    };

    for (let index = 0; index < 3; index += 1) {
      server.coordinator.storeJoinRequest({
        groupId: "join-paged",
        requesterStablePubkey: `requester-${index}`,
        keyPackageRef: `kp-ref-${index}`,
      });
    }
    const consumed = Array.from({ length: 501 }, (_, index) => ({
      gid: "join-paged",
      pk: `requester-${index}`,
      at: index + 1,
    }));

    const result = await client.FetchManyPendingJoinRequests({
      groups: [{ gid: "join-paged" }],
      consumed,
      limit: 1,
    });

    // Three single-record pages are followed and aggregated transparently.
    expect(result.requests.map((request) => request.pk)).toEqual([
      "requester-0",
      "requester-1",
      "requester-2",
    ]);
    expect(consumedLengths.length).toBeGreaterThan(1);
    expect(Math.max(...consumedLengths)).toBeLessThanOrEqual(500);
    // The CLI followed the server continuation until it was absent.
    expect(limits.slice(0, 2)).toEqual([1, 1]);
  });

  test("accepts a legacy full response without a continuation", async () => {
    const { server, client } = await setup();
    for (let index = 0; index < 3; index += 1) {
      await client.PostGroupMessage({
        gid: "legacy-page",
        msg_64: encodeBase64(Uint8Array.from([index + 1])),
      });
    }
    const fetchPage = server.adapter.fetchManyGroupMessages.bind(
      server.adapter,
    );
    server.adapter.fetchManyGroupMessages = (input) =>
      fetchPage({ groups: input.groups });

    const stored = await client.FetchManyGroupMessages({
      groups: [{ gid: "legacy-page" }],
      limit: 1,
    });
    expect(stored.messages.map((message) => message.cursor)).toEqual([1, 2, 3]);
  });

  test("with transport encryption required, requests are gift-wrapped and stored once", async () => {
    const { relayHub, serverPubkey, client } = await setup("required");
    const posted = await client.PostGroupMessage({
      gid: "g",
      msg_64: encodeBase64(new Uint8Array([1, 2, 3])),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const stored = await client.FetchManyGroupMessages({
      groups: [{ gid: posted.gid }],
    });

    expect(clientKinds(relayHub, serverPubkey)).toEqual(
      new Set([EPHEMERAL_GIFT_WRAP_KIND]),
    );
    expect(stored.messages).toHaveLength(1);
    expect(stored.messages[0]?.cursor).toBe(posted.cursor);
  });

  test("CliSession passes transportEncryption to its coordinator clients", async () => {
    const relayHub = new MockRelayHub();
    const serverSigner = new PrivateKeySigner();
    const serverPubkey = await serverSigner.getPublicKey();
    const server = await connectServer({
      signer: serverSigner,
      relayHandler: relayHub.createRelayHandler(),
    });
    cleanups.push(() => server.transport.close());
    const session = new CliSession({
      serverPubkey,
      relayHandler: relayHub.createRelayHandler(),
      transportEncryption: "required",
    });
    cleanups.push(() => session.disconnect());

    await session.generateKeyPackage("kp", { lastResort: true });
    expect(await session.fetchWelcomes()).toEqual([]);

    expect(clientKinds(relayHub, serverPubkey)).toEqual(
      new Set([EPHEMERAL_GIFT_WRAP_KIND]),
    );
  });

  test("openPersistentSession reaches extra coordinators through their own relays", async () => {
    const relayHub = new MockRelayHub();
    const serverSigner = new PrivateKeySigner();
    const serverPubkey = await serverSigner.getPublicKey();
    const server = await connectServer({
      signer: serverSigner,
      relayHandler: relayHub.createRelayHandler(),
    });
    cleanups.push(() => server.transport.close());
    const opened = await openPersistentSession({
      // Never contacted: every call below names the extra coordinator.
      serverPubkey: await new PrivateKeySigner().getPublicKey(),
      relays: ["wss://relay.invalid"],
      coordinators: {
        [serverPubkey]: {
          serverPubkey,
          relayHandler: relayHub.createRelayHandler(),
        },
      },
      transportEncryption: "required",
    });
    cleanups.push(() => opened.close());

    await opened.session.generateKeyPackage("kp", {
      lastResort: true,
      coordinatorKey: serverPubkey,
    });
    expect(await opened.session.fetchWelcomes(serverPubkey)).toEqual([]);

    expect(clientKinds(relayHub, serverPubkey)).toEqual(
      new Set([EPHEMERAL_GIFT_WRAP_KIND]),
    );
    expect(
      (await opened.session.listAvailableKeyPackages(serverPubkey)).map(
        (entry) => entry.pk,
      ),
    ).toEqual([opened.session.stablePubkey]);
  });
});
