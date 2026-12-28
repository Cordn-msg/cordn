import { describe, expect, test } from "vitest";
import { finalizeEvent } from "nostr-tools/pure";
import { bech32 } from "@scure/base";
import {
  createGroup,
  encode,
  keyPackageEncoder,
  mlsMessageEncoder,
  protocolVersions,
  unsafeTestingAuthenticationService,
  wireformats,
} from "ts-mls";

import { Coordinator } from "@cordn/coordinator";
import {
  createApplicationMessageBytes,
  createMemberArtifacts,
  createWelcomeForNewMember,
  createActor,
  createPrivateMessage,
  getTestCiphersuite,
} from "@cordn/test-utils";
import { CoordinatorAdapter } from "./coordinatorMethods.ts";
import { encodeBase64 } from "@cordn/core";
import type { ServerLogger } from "./logger.ts";
import {
  MAX_COORDINATOR_MLS_PAYLOAD_BYTES,
  postLiveGroupMessagesInputSchema,
  subscribeManyGroupMessagesInputSchema,
} from "@cordn/core";

const TEST_ABUSE_PROTECTION = {
  rateLimit: {
    enabled: true,
    refillPerMinute: 500,
    burst: 160,
    idleTtlMs: 3_600_000,
  },
  keyPackageQuota: {
    maxPerIdentity: 50,
    maxLastResortPerIdentity: 1,
  },
  logRejections: false,
} as const;

function createPublicationEvent(params: {
  pubkey: string;
  secretKey: Uint8Array;
  keyPackageBase64: string;
}) {
  return finalizeEvent(
    {
      kind: 1111,
      created_at: 1_700_000_000,
      tags: [],
      content: JSON.stringify({
        params: {
          arguments: {
            kp_64: params.keyPackageBase64,
          },
        },
      }),
    },
    params.secretKey,
  );
}

function encodeWelcomeAsBase64(
  welcome: Parameters<typeof encodeWelcomeRecord>[0],
): string {
  return encodeBase64(encodeWelcomeRecord(welcome));
}

function encodeWelcomeRecord(welcome: {
  welcome: import("ts-mls").Welcome;
}): Uint8Array;
function encodeWelcomeRecord(welcome: import("ts-mls").Welcome): Uint8Array;
function encodeWelcomeRecord(
  welcome: import("ts-mls").Welcome | { welcome: import("ts-mls").Welcome },
): Uint8Array {
  const value = "welcome" in welcome ? welcome.welcome : welcome;

  return encode(mlsMessageEncoder, {
    version: protocolVersions.mls10,
    wireformat: wireformats.mls_welcome,
    welcome: value,
  });
}

function createExtra(clientPubkey?: string, requestEventId?: string) {
  return {
    _meta: clientPubkey
      ? {
          clientPubkey,
          ...(requestEventId ? { requestEventId } : {}),
        }
      : {},
  } as never;
}

function createTestLogger(): {
  logger: ServerLogger;
  entries: Array<{
    level: "debug" | "info" | "warn" | "error";
    bindings: Record<string, unknown>;
    message: string;
  }>;
} {
  const entries: Array<{
    level: "debug" | "info" | "warn" | "error";
    bindings: Record<string, unknown>;
    message: string;
  }> = [];

  return {
    entries,
    logger: {
      debug(bindings, message) {
        entries.push({ level: "debug", bindings, message });
      },
      info(bindings, message) {
        entries.push({ level: "info", bindings, message });
      },
      warn(bindings, message) {
        entries.push({ level: "warn", bindings, message });
      },
      error(bindings, message) {
        entries.push({ level: "error", bindings, message });
      },
    },
  };
}

describe("CoordinatorAdapter", () => {
  test("maps injected client identity into self-scoped operations", async () => {
    const coordinator = new Coordinator();
    const alice = await createMemberArtifacts(createActor("alice"));
    const publicationEvent = createPublicationEvent({
      pubkey: alice.actor.stablePubkey,
      secretKey: alice.actor.secretKey,
      keyPackageBase64: encodeBase64(
        encode(keyPackageEncoder, alice.keyPackage),
      ),
    });
    const adapter = new CoordinatorAdapter(coordinator, (requestEventId) =>
      requestEventId === publicationEvent.id ? publicationEvent : null,
    );

    const published = await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-alice",
        kp_64: encodeBase64(encode(keyPackageEncoder, alice.keyPackage)),
      },
      createExtra(alice.actor.stablePubkey, publicationEvent.id),
    );

    expect(published.content).toEqual([]);
    expect(published.structuredContent.kp_ref).toBe("kp-ref-alice");

    const consumed = adapter.consumeKeyPackage({
      id: alice.actor.stablePubkey,
    });

    expect(consumed.content).toEqual([]);
    expect(consumed.structuredContent.keyPackage?.pk).toBe(
      alice.actor.stablePubkey,
    );
    expect(consumed.structuredContent.keyPackage?.kp_ref).toBe("kp-ref-alice");
    expect(consumed.structuredContent.keyPackage?.event).toMatchObject({
      id: publicationEvent.id,
      pubkey: publicationEvent.pubkey,
      created_at: publicationEvent.created_at,
      kind: publicationEvent.kind,
      tags: publicationEvent.tags,
      content: publicationEvent.content,
      sig: publicationEvent.sig,
    });
  });

  test("lists available key packages without consuming them", async () => {
    const coordinator = new Coordinator();
    const alice = await createMemberArtifacts(createActor("alice"));
    const bob = await createMemberArtifacts(createActor("bob"));
    const aliceEvent = createPublicationEvent({
      pubkey: alice.actor.stablePubkey,
      secretKey: alice.actor.secretKey,
      keyPackageBase64: encodeBase64(
        encode(keyPackageEncoder, alice.keyPackage),
      ),
    });
    const bobEvent = createPublicationEvent({
      pubkey: bob.actor.stablePubkey,
      secretKey: bob.actor.secretKey,
      keyPackageBase64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
    });
    const adapter = new CoordinatorAdapter(coordinator, (requestEventId) => {
      if (requestEventId === aliceEvent.id) {
        return aliceEvent;
      }

      if (requestEventId === bobEvent.id) {
        return bobEvent;
      }

      return null;
    });

    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-alice",
        kp_64: encodeBase64(encode(keyPackageEncoder, alice.keyPackage)),
      },
      createExtra(alice.actor.stablePubkey, aliceEvent.id),
    );

    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-bob",
        kp_64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
      },
      createExtra(bob.actor.stablePubkey, bobEvent.id),
    );

    const listed = adapter.listAvailableKeyPackages({});

    expect(listed.content).toEqual([]);
    expect(listed.structuredContent.keyPackages).toHaveLength(2);
    expect(
      listed.structuredContent.keyPackages.map((entry) => entry.pk),
    ).toEqual([alice.actor.stablePubkey, bob.actor.stablePubkey]);

    // Bounded reads are newest-first; the legacy full list stays ascending.
    const firstPage = adapter.listAvailableKeyPackages({ limit: 1 });
    expect(firstPage.structuredContent.keyPackages[0]?.kp_ref).toBe(
      "kp-ref-bob",
    );
    // Cursors are opaque storage sequences, not key package refs.
    expect(firstPage.structuredContent.next?.cursor).toMatch(/^\d+:\d+$/);
    expect(firstPage.structuredContent.next?.limit).toBe(1);
    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-bob-later",
        kp_64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
      },
      createExtra(bob.actor.stablePubkey, bobEvent.id),
    );
    const secondPage = adapter.listAvailableKeyPackages({
      ...firstPage.structuredContent.next,
    });
    expect(secondPage.structuredContent.keyPackages[0]?.kp_ref).toBe(
      "kp-ref-alice",
    );
    expect(secondPage.structuredContent.next).toBeUndefined();

    const consumed = adapter.consumeKeyPackage({
      id: alice.actor.stablePubkey,
    });
    expect(consumed.structuredContent.keyPackage?.pk).toBe(
      alice.actor.stablePubkey,
    );
  });

  test("searches key packages by hex pubkey or npub across pages", async () => {
    const coordinator = new Coordinator();
    const alice = await createMemberArtifacts(createActor("alice-search"));
    // A second key package for the same identity.
    const aliceNext = await createMemberArtifacts(alice.actor);
    const bob = await createMemberArtifacts(createActor("bob-search"));
    const aliceEvent = createPublicationEvent({
      pubkey: alice.actor.stablePubkey,
      secretKey: alice.actor.secretKey,
      keyPackageBase64: encodeBase64(
        encode(keyPackageEncoder, alice.keyPackage),
      ),
    });
    const bobEvent = createPublicationEvent({
      pubkey: bob.actor.stablePubkey,
      secretKey: bob.actor.secretKey,
      keyPackageBase64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
    });
    const adapter = new CoordinatorAdapter(coordinator, (requestEventId) => {
      if (requestEventId === aliceEvent.id) {
        return aliceEvent;
      }

      if (requestEventId === bobEvent.id) {
        return bobEvent;
      }

      return null;
    });

    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-alice-search-1",
        kp_64: encodeBase64(encode(keyPackageEncoder, alice.keyPackage)),
      },
      createExtra(alice.actor.stablePubkey, aliceEvent.id),
    );
    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-bob-search",
        kp_64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
      },
      createExtra(bob.actor.stablePubkey, bobEvent.id),
    );
    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-alice-search-2",
        kp_64: encodeBase64(encode(keyPackageEncoder, aliceNext.keyPackage)),
      },
      createExtra(alice.actor.stablePubkey, aliceEvent.id),
    );

    const npubOf = (pubkey: string) =>
      bech32.encode("npub", bech32.toWords(Buffer.from(pubkey, "hex")), 5000);

    expect(
      adapter
        .listAvailableKeyPackages({
          search: [bob.actor.stablePubkey.toUpperCase()],
        })
        .structuredContent.keyPackages.map((entry) => entry.kp_ref),
    ).toEqual(["kp-bob-search"]);
    expect(
      adapter.listAvailableKeyPackages({
        search: [npubOf(bob.actor.stablePubkey)],
      }).structuredContent.keyPackages,
    ).toMatchObject([{ pk: bob.actor.stablePubkey }]);
    expect(
      adapter.listAvailableKeyPackages({ search: ["0".repeat(64)] })
        .structuredContent.keyPackages,
    ).toEqual([]);

    // Mixed sources in one request: uppercase hex, then npubs, plus a
    // cross-format duplicate of Alice.
    const firstPage = adapter.listAvailableKeyPackages({
      search: [
        alice.actor.stablePubkey.toUpperCase(),
        npubOf(bob.actor.stablePubkey),
        npubOf(alice.actor.stablePubkey),
      ],
      limit: 2,
    });
    expect(
      firstPage.structuredContent.keyPackages.map((entry) => entry.kp_ref),
    ).toEqual(["kp-alice-search-2", "kp-bob-search"]);
    expect(firstPage.structuredContent.next?.search).toEqual([
      alice.actor.stablePubkey,
      bob.actor.stablePubkey,
    ]);

    const secondPage = adapter.listAvailableKeyPackages({
      ...firstPage.structuredContent.next,
    });
    expect(
      secondPage.structuredContent.keyPackages.map((entry) => entry.kp_ref),
    ).toEqual(["kp-alice-search-1"]);
    expect(secondPage.structuredContent.next).toBeUndefined();

    expect(() =>
      adapter.listAvailableKeyPackages({ search: ["npub1invalid"] }),
    ).toThrow("Invalid pubkey");
  });

  test("removes only caller-owned key packages", async () => {
    const coordinator = new Coordinator();
    const alice = await createMemberArtifacts(createActor("alice-remove"));
    const bob = await createMemberArtifacts(createActor("bob-remove"));
    const aliceEvent = createPublicationEvent({
      pubkey: alice.actor.stablePubkey,
      secretKey: alice.actor.secretKey,
      keyPackageBase64: encodeBase64(
        encode(keyPackageEncoder, alice.keyPackage),
      ),
    });
    const bobEvent = createPublicationEvent({
      pubkey: bob.actor.stablePubkey,
      secretKey: bob.actor.secretKey,
      keyPackageBase64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
    });
    const adapter = new CoordinatorAdapter(coordinator, (requestEventId) => {
      if (requestEventId === aliceEvent.id) {
        return aliceEvent;
      }

      if (requestEventId === bobEvent.id) {
        return bobEvent;
      }

      return null;
    });

    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-alice-remove",
        kp_64: encodeBase64(encode(keyPackageEncoder, alice.keyPackage)),
      },
      createExtra(alice.actor.stablePubkey, aliceEvent.id),
    );
    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-bob-remove",
        kp_64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
      },
      createExtra(bob.actor.stablePubkey, bobEvent.id),
    );

    expect(
      adapter.removeKeyPackages(
        { kp_refs: ["kp-ref-alice-remove"] },
        createExtra(alice.actor.stablePubkey),
      ).structuredContent.kp_refs,
    ).toEqual(["kp-ref-alice-remove"]);
    expect(coordinator.getKeyPackage("kp-ref-alice-remove")).toBeNull();
    expect(() =>
      adapter.removeKeyPackages(
        { kp_refs: ["kp-ref-bob-remove"] },
        createExtra(alice.actor.stablePubkey),
      ),
    ).toThrow("Unauthorized key package ref: kp-ref-bob-remove");
    expect(() =>
      adapter.removeKeyPackages(
        { kp_refs: ["kp-ref-missing-remove"] },
        createExtra(alice.actor.stablePubkey),
      ),
    ).toThrow("Unknown key package ref: kp-ref-missing-remove");
  });

  test("rejects missing injected client pubkey on self-scoped operations", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const alice = await createMemberArtifacts(createActor("alice"));

    await expect(
      adapter.publishKeyPackage(
        {
          kp_ref: "kp-ref-alice",
          kp_64: encodeBase64(encode(keyPackageEncoder, alice.keyPackage)),
        },
        createExtra(),
      ),
    ).rejects.toThrow("Missing injected client pubkey");
  });

  test("rejects invalid base64 and malformed payloads", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const alice = await createMemberArtifacts(createActor("alice"));

    await expect(
      adapter.publishKeyPackage(
        {
          kp_ref: "kp-ref-alice",
          kp_64: "!!!",
        },
        createExtra(alice.actor.stablePubkey),
      ),
    ).rejects.toThrow("Invalid kp_64");
  });

  test("round-trips welcomes and queued group messages as base64 structured outputs", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const alice = await createMemberArtifacts(createActor("alice"));
    const bob = await createMemberArtifacts(createActor("bob"));
    const cipherSuite = await getTestCiphersuite();
    const aliceState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-alice-bob"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });

    const group = await createWelcomeForNewMember({
      senderState: aliceState,
      member: bob,
    });

    const stored = adapter.storeWelcome({
      target_pk: bob.actor.stablePubkey,
      kp_ref: group.keyPackageRefHex,
      welcome_64: encodeWelcomeAsBase64(group.welcome),
    });

    expect(stored.content).toEqual([]);
    expect(stored.structuredContent.at).toBeTypeOf("number");

    const fetchedWelcomes = adapter.fetchPendingWelcomes(
      {},
      createExtra(bob.actor.stablePubkey),
    );
    expect(fetchedWelcomes.structuredContent.welcomes).toHaveLength(1);
    expect(fetchedWelcomes.structuredContent.welcomes[0]?.kp_ref).toBe(
      group.keyPackageRefHex,
    );

    const messageBytes = await createApplicationMessageBytes({
      state: group.senderState,
      plaintext: "hello from alice",
    });

    const posted = adapter.postGroupMessage({
      gid: "group-alice-bob",
      msg_64: encodeBase64(messageBytes.encodedMessage),
    });

    expect(posted.content).toEqual([]);

    const fetchedMessages = adapter.fetchManyGroupMessages({
      groups: [{ gid: posted.structuredContent.gid }],
    });

    expect(fetchedMessages.content).toEqual([]);
    expect(fetchedMessages.structuredContent.messages).toHaveLength(1);
    expect(fetchedMessages.structuredContent.messages[0]?.msg_64).toBe(
      encodeBase64(messageBytes.encodedMessage),
    );

    const fetchedManyMessages = adapter.fetchManyGroupMessages({
      groups: [{ gid: posted.structuredContent.gid, after: 0 }],
    });

    expect(fetchedManyMessages.content).toEqual([]);
    expect(fetchedManyMessages.structuredContent.messages).toHaveLength(1);
    expect(fetchedManyMessages.structuredContent.messages[0]).toMatchObject({
      cursor: posted.structuredContent.cursor,
      gid: posted.structuredContent.gid,
      msg_64: encodeBase64(messageBytes.encodedMessage),
    });
  });

  test("round-trips gid through postGroupMessage contract", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);

    // Post with gid → coordinator uses encrypted path (skips MLS decoding).
    const encryptedOpaque = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);
    const posted = adapter.postGroupMessage({
      gid: "encrypted-topic",
      msg_64: encodeBase64(encryptedOpaque),
    });

    expect(posted.content).toEqual([]);
    expect(posted.structuredContent.gid).toBe("encrypted-topic");
    expect(posted.structuredContent.cursor).toBe(1);
    expect(posted.structuredContent.at).toBeTypeOf("number");

    // Fetch returns the posted message.
    const fetched = adapter.fetchManyGroupMessages({
      groups: [{ gid: "encrypted-topic" }],
    });
    expect(fetched.structuredContent.messages).toHaveLength(1);
    expect(fetched.structuredContent.messages[0]).toMatchObject({
      gid: "encrypted-topic",
      msg_64: encodeBase64(encryptedOpaque),
    });
  });

  test("paginates multi-group fetches without mixing group cursors", () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    for (const [gid, count] of [
      ["alpha", 3],
      ["beta", 2],
    ] as const) {
      for (let index = 0; index < count; index += 1) {
        adapter.postGroupMessage({
          gid,
          msg_64: encodeBase64(Uint8Array.from([index + 1])),
        });
      }
    }

    const first = adapter.fetchManyGroupMessages({
      groups: [{ gid: "alpha" }, { gid: "beta" }, { gid: "empty" }],
      limit: 2,
    });
    expect(
      first.structuredContent.messages.map((message) => [
        message.gid,
        message.cursor,
      ]),
    ).toEqual([
      ["alpha", 1],
      ["alpha", 2],
    ]);

    adapter.postGroupMessage({
      gid: "alpha",
      msg_64: encodeBase64(Uint8Array.from([4])),
    });
    adapter.postGroupMessage({
      gid: "beta",
      msg_64: encodeBase64(Uint8Array.from([3])),
    });
    const second = adapter.fetchManyGroupMessages({
      ...first.structuredContent.next!,
    });
    expect(
      second.structuredContent.messages.map((message) => [
        message.gid,
        message.cursor,
      ]),
    ).toEqual([
      ["alpha", 3],
      ["beta", 1],
    ]);

    const third = adapter.fetchManyGroupMessages({
      ...second.structuredContent.next!,
    });
    expect(
      third.structuredContent.messages.map((message) => [
        message.gid,
        message.cursor,
      ]),
    ).toEqual([["beta", 2]]);
    expect(third.structuredContent.next).toBeUndefined();

    const legacy = adapter.fetchManyGroupMessages({
      groups: [{ gid: "alpha" }, { gid: "beta" }, { gid: "empty" }],
    });
    expect(legacy.structuredContent.messages).toHaveLength(7);
    expect(legacy.structuredContent.next).toBeUndefined();
  });

  test("separates an exact 500-record page from record 501", () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    for (let cursor = 1; cursor <= 501; cursor += 1) {
      coordinator.postGroupMessage({
        groupId: "page-boundary",
        opaqueMessage: Uint8Array.from([1]),
      });
    }

    const first = adapter.fetchManyGroupMessages({
      groups: [{ gid: "page-boundary" }],
      limit: 500,
    });
    expect(first.structuredContent.messages).toHaveLength(500);
    expect(first.structuredContent.next?.groups).toEqual([
      { gid: "page-boundary", after: 500, before: 502 },
    ]);

    const second = adapter.fetchManyGroupMessages({
      ...first.structuredContent.next!,
    });
    expect(
      second.structuredContent.messages.map((message) => message.cursor),
    ).toEqual([501]);
    expect(second.structuredContent.next).toBeUndefined();
  });

  test("returns an individually oversized record alone and still advances", () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    adapter.postGroupMessage({
      gid: "large-page",
      msg_64: encodeBase64(new Uint8Array(300 * 1024)),
    });
    adapter.postGroupMessage({
      gid: "large-page",
      msg_64: encodeBase64(Uint8Array.from([2])),
    });

    const first = adapter.fetchManyGroupMessages({
      groups: [{ gid: "large-page" }],
      limit: 10,
    });
    expect(first.structuredContent.messages).toHaveLength(1);
    expect(first.structuredContent.next?.groups[0]?.after).toBe(1);

    const second = adapter.fetchManyGroupMessages({
      ...first.structuredContent.next!,
    });
    expect(second.structuredContent.messages[0]?.cursor).toBe(2);
    expect(second.structuredContent.next).toBeUndefined();
  });

  test("keeps a group's position when its first record exceeds the remaining byte budget", () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    adapter.postGroupMessage({
      gid: "budget-small",
      msg_64: encodeBase64(Uint8Array.from([1])),
    });
    adapter.postGroupMessage({
      gid: "budget-large",
      msg_64: encodeBase64(new Uint8Array(300 * 1024)),
    });
    adapter.postGroupMessage({
      gid: "budget-large",
      msg_64: encodeBase64(Uint8Array.from([2])),
    });

    // The small group finishes the page's byte budget, so the large group's
    // first record is not taken at all and its continuation must not advance.
    const first = adapter.fetchManyGroupMessages({
      groups: [{ gid: "budget-small" }, { gid: "budget-large" }],
      limit: 10,
    });
    expect(
      first.structuredContent.messages.map((message) => [
        message.gid,
        message.cursor,
      ]),
    ).toEqual([["budget-small", 1]]);
    expect(first.structuredContent.next?.groups).toEqual([
      { gid: "budget-large", before: 3 },
    ]);

    const second = adapter.fetchManyGroupMessages({
      ...first.structuredContent.next!,
    });
    expect(
      second.structuredContent.messages.map((message) => message.cursor),
    ).toEqual([1]);
    const third = adapter.fetchManyGroupMessages({
      ...second.structuredContent.next!,
    });
    expect(
      third.structuredContent.messages.map((message) => message.cursor),
    ).toEqual([2]);
    expect(third.structuredContent.next).toBeUndefined();
  });

  test("paginates welcomes with opaque cursors and retires acks first", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const alice = await createMemberArtifacts(
      createActor("alice-welcome-page"),
    );
    const bob = await createMemberArtifacts(createActor("bob-welcome-page"));
    const cipherSuite = await getTestCiphersuite();
    let aliceState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-welcome-page"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });

    const storedRefs: string[] = [];
    for (const name of ["carol-page", "dave-page", "erin-page"]) {
      const member = await createMemberArtifacts(createActor(name));
      const fixture = await createWelcomeForNewMember({
        senderState: aliceState,
        member,
      });
      aliceState = fixture.senderState;
      storedRefs.push(fixture.keyPackageRefHex);
      adapter.storeWelcome({
        target_pk: bob.actor.stablePubkey,
        kp_ref: fixture.keyPackageRefHex,
        welcome_64: encodeWelcomeAsBase64(fixture.welcome),
      });
    }

    const legacy = adapter.fetchPendingWelcomes(
      {},
      createExtra(bob.actor.stablePubkey),
    );
    expect(legacy.structuredContent.welcomes.map((w) => w.kp_ref)).toEqual(
      storedRefs,
    );
    expect(legacy.structuredContent.next).toBeUndefined();

    const first = adapter.fetchPendingWelcomes(
      { limit: 2 },
      createExtra(bob.actor.stablePubkey),
    );
    expect(first.structuredContent.welcomes).toHaveLength(2);
    expect(first.structuredContent.next?.cursor).toMatch(/^\d+:\d+$/);

    const lateMember = await createMemberArtifacts(createActor("frank-page"));
    const lateFixture = await createWelcomeForNewMember({
      senderState: aliceState,
      member: lateMember,
    });
    aliceState = lateFixture.senderState;
    storedRefs.push(lateFixture.keyPackageRefHex);
    adapter.storeWelcome({
      target_pk: bob.actor.stablePubkey,
      kp_ref: lateFixture.keyPackageRefHex,
      welcome_64: encodeWelcomeAsBase64(lateFixture.welcome),
    });

    // A separate drain call retires the first page; its cursor remains valid.
    adapter.fetchPendingWelcomes(
      {
        consumed: first.structuredContent.welcomes.map((welcome) => ({
          kp_ref: welcome.kp_ref,
          at: welcome.at,
        })),
        limit: 1,
      },
      createExtra(bob.actor.stablePubkey),
    );
    const second = adapter.fetchPendingWelcomes(
      { ...first.structuredContent.next! },
      createExtra(bob.actor.stablePubkey),
    );
    expect(second.structuredContent.welcomes.map((w) => w.kp_ref)).toEqual([
      storedRefs[2],
    ]);
    expect(second.structuredContent.next).toBeUndefined();
    expect(
      adapter
        .fetchPendingWelcomes({}, createExtra(bob.actor.stablePubkey))
        .structuredContent.welcomes.map((w) => w.kp_ref),
    ).toEqual(storedRefs.slice(2));
  });

  test("paginates join requests across groups with independent cursors", () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    for (const [gid, count] of [
      ["join-alpha", 3],
      ["join-beta", 2],
    ] as const) {
      for (let index = 0; index < count; index += 1) {
        coordinator.storeJoinRequest({
          groupId: gid,
          requesterStablePubkey: `${gid}-${index}`,
          keyPackageRef: `kp-${gid}-${index}`,
        });
      }
    }

    const legacy = adapter.fetchManyPendingJoinRequests({
      groups: [{ gid: "join-alpha" }, { gid: "join-beta" }],
    });
    expect(legacy.structuredContent.requests).toHaveLength(5);
    expect(legacy.structuredContent.next).toBeUndefined();

    const first = adapter.fetchManyPendingJoinRequests({
      groups: [
        { gid: "join-alpha" },
        { gid: "join-beta" },
        { gid: "join-empty" },
      ],
      limit: 2,
    });
    expect(
      first.structuredContent.requests.map((request) => [
        request.gid,
        request.pk,
      ]),
    ).toEqual([
      ["join-alpha", "join-alpha-0"],
      ["join-alpha", "join-alpha-1"],
    ]);
    expect(
      first.structuredContent.next?.groups.map((group) => group.gid),
    ).toEqual(["join-alpha", "join-beta", "join-empty"]);

    for (const gid of ["join-alpha", "join-beta"]) {
      coordinator.storeJoinRequest({
        groupId: gid,
        requesterStablePubkey: `${gid}-later`,
        keyPackageRef: `kp-${gid}-later`,
      });
    }
    const second = adapter.fetchManyPendingJoinRequests({
      ...first.structuredContent.next!,
    });
    expect(
      second.structuredContent.requests.map((request) => [
        request.gid,
        request.pk,
      ]),
    ).toEqual([
      ["join-alpha", "join-alpha-2"],
      ["join-beta", "join-beta-0"],
    ]);

    const third = adapter.fetchManyPendingJoinRequests({
      ...second.structuredContent.next!,
    });
    expect(
      third.structuredContent.requests.map((request) => [
        request.gid,
        request.pk,
      ]),
    ).toEqual([["join-beta", "join-beta-1"]]);
    expect(third.structuredContent.next).toBeUndefined();
  });

  test("rejects malformed pagination cursors and unrequested acks", () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const extra = createExtra("bob-page-guard");

    expect(() =>
      adapter.listAvailableKeyPackages({ limit: 2, cursor: "not-a-cursor" }),
    ).toThrow("Invalid pagination cursor");
    expect(() =>
      adapter.fetchPendingWelcomes({ limit: 2, cursor: "1.5" }, extra),
    ).toThrow("Invalid pagination cursor");
    expect(() =>
      adapter.fetchManyPendingJoinRequests({
        groups: [{ gid: "guarded" }],
        limit: 2,
        consumed: [{ gid: "other-group", pk: "pk", at: 1 }],
      }),
    ).toThrow("Consumed join request belongs to an unrequested group");
  });

  test("enforces the decoded MLS payload ceiling exactly", () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const atLimit = encodeBase64(
      Uint8Array.from({ length: MAX_COORDINATOR_MLS_PAYLOAD_BYTES }, () => 7),
    );

    expect(
      adapter.postGroupMessage({ gid: "payload-limit", msg_64: atLimit })
        .structuredContent.cursor,
    ).toBe(1);
    expect(() =>
      adapter.postGroupMessage({
        gid: "payload-limit",
        msg_64: encodeBase64(
          Uint8Array.from(
            { length: MAX_COORDINATOR_MLS_PAYLOAD_BYTES + 1 },
            () => 7,
          ),
        ),
      }),
    ).toThrow("Invalid msg_64");
  });

  test("round-trips welcome after cursor hint through store/fetch contract", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const alice = await createMemberArtifacts(
      createActor("alice-welcome-after"),
    );
    const bob = await createMemberArtifacts(createActor("bob-welcome-after"));
    const cipherSuite = await getTestCiphersuite();
    const aliceState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-welcome-after"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });
    const fixture = await createWelcomeForNewMember({
      senderState: aliceState,
      member: bob,
    });

    // Store with after cursor hint.
    adapter.storeWelcome({
      target_pk: bob.actor.stablePubkey,
      kp_ref: fixture.keyPackageRefHex,
      welcome_64: encodeWelcomeAsBase64(fixture.welcome),
      after: 42,
    });

    // Fetch returns the after cursor.
    const fetched = adapter.fetchPendingWelcomes(
      {},
      createExtra(bob.actor.stablePubkey),
    );
    expect(fetched.structuredContent.welcomes).toHaveLength(1);
    expect(fetched.structuredContent.welcomes[0]).toMatchObject({
      kp_ref: fixture.keyPackageRefHex,
      after: 42,
    });

    // Old-style welcome without after returns undefined (backward compat).
    adapter.storeWelcome({
      target_pk: bob.actor.stablePubkey,
      kp_ref: "no-after-ref",
      welcome_64: encodeWelcomeAsBase64(fixture.welcome),
    });
    const secondFetch = adapter.fetchPendingWelcomes(
      {},
      createExtra(bob.actor.stablePubkey),
    );
    const withoutAfter = secondFetch.structuredContent.welcomes.find(
      (w) => w.kp_ref === "no-after-ref",
    );
    expect(withoutAfter?.after).toBeUndefined();
  });

  test("retires a welcome via the consumed ack on fetchPendingWelcomes", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const alice = await createMemberArtifacts(createActor("alice-consume"));
    const bob = await createMemberArtifacts(createActor("bob-consume"));
    const cipherSuite = await getTestCiphersuite();
    const aliceState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-consume"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });
    const fixture = await createWelcomeForNewMember({
      senderState: aliceState,
      member: bob,
    });

    adapter.storeWelcome({
      target_pk: bob.actor.stablePubkey,
      kp_ref: fixture.keyPackageRefHex,
      welcome_64: encodeWelcomeAsBase64(fixture.welcome),
    });

    const observed = adapter.fetchPendingWelcomes(
      {},
      createExtra(bob.actor.stablePubkey),
    );
    expect(observed.structuredContent.welcomes).toHaveLength(1);
    const welcome = observed.structuredContent.welcomes[0]!;

    // Echo the consumed ref back; the welcome is retired and not returned.
    const after = adapter.fetchPendingWelcomes(
      { consumed: [{ kp_ref: welcome.kp_ref, at: welcome.at }] },
      createExtra(bob.actor.stablePubkey),
    );
    expect(after.structuredContent.welcomes).toHaveLength(0);
  });

  test("round-trips join requests with validation and deduplication", async () => {
    const coordinator = new Coordinator();
    const alice = await createMemberArtifacts(createActor("alice-join-req"));
    const bob = await createMemberArtifacts(createActor("bob-join-req"));
    const aliceEvent = createPublicationEvent({
      pubkey: alice.actor.stablePubkey,
      secretKey: alice.actor.secretKey,
      keyPackageBase64: encodeBase64(
        encode(keyPackageEncoder, alice.keyPackage),
      ),
    });
    const bobEvent = createPublicationEvent({
      pubkey: bob.actor.stablePubkey,
      secretKey: bob.actor.secretKey,
      keyPackageBase64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
    });
    const adapter = new CoordinatorAdapter(coordinator, (requestEventId) => {
      if (requestEventId === aliceEvent.id) return aliceEvent;
      if (requestEventId === bobEvent.id) return bobEvent;
      return null;
    });

    // Publish key packages for alice and bob.
    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-alice-join",
        kp_64: encodeBase64(encode(keyPackageEncoder, alice.keyPackage)),
      },
      createExtra(alice.actor.stablePubkey, aliceEvent.id),
    );
    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-bob-join",
        kp_64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
      },
      createExtra(bob.actor.stablePubkey, bobEvent.id),
    );

    // Seed a group via the coordinator so getGroupRouting finds it.
    coordinator.postGroupMessage({
      groupId: "group-join-req",
      opaqueMessage: createPrivateMessage({
        groupId: "group-join-req",
        epoch: 1n,
        contentType: 1,
        bytes: [1],
      }),
    });
    const gid = "group-join-req";

    // Success: join request for a group with no messages (bootstrap scenario).
    // The coordinator no longer requires group existence for join requests,
    // allowing freshly created groups to accept join requests immediately.
    const bootstrapStored = adapter.storeJoinRequest(
      { gid: "brand-new-group", kp_ref: "kp-ref-alice-join" },
      createExtra(alice.actor.stablePubkey),
    );
    expect(bootstrapStored.structuredContent.at).toBeTypeOf("number");

    // Reject: unknown key package ref.
    expect(() =>
      adapter.storeJoinRequest(
        { gid, kp_ref: "kp-ref-unknown" },
        createExtra(alice.actor.stablePubkey),
      ),
    ).toThrow("Unknown key package ref");

    // Reject: unauthorized key package ref (bob's KP, alice calling).
    expect(() =>
      adapter.storeJoinRequest(
        { gid, kp_ref: "kp-ref-bob-join" },
        createExtra(alice.actor.stablePubkey),
      ),
    ).toThrow("Unauthorized key package ref");

    // Reject: missing client pubkey.
    expect(() =>
      adapter.storeJoinRequest(
        { gid, kp_ref: "kp-ref-alice-join" },
        createExtra(),
      ),
    ).toThrow("Missing injected client pubkey");

    // Success: alice stores a join request for her own KP.
    const stored = adapter.storeJoinRequest(
      { gid, kp_ref: "kp-ref-alice-join" },
      createExtra(alice.actor.stablePubkey),
    );
    expect(stored.content).toEqual([]);
    expect(stored.structuredContent.at).toBeTypeOf("number");

    // Dedup: re-storing must not create a second row (verified downstream via
    // toHaveLength(2)). The dedup path intentionally refreshes `createdAt` in
    // place to evade an admin's recorded consume ref, so the contract here is
    // monotonic — `at` never moves backwards — not equality. Wall-clock time
    // can straddle a ms boundary on slow CI runners, so don't pin equality.
    const storedAgain = adapter.storeJoinRequest(
      { gid, kp_ref: "kp-ref-alice-join" },
      createExtra(alice.actor.stablePubkey),
    );
    expect(storedAgain.structuredContent.at).toBeGreaterThanOrEqual(
      stored.structuredContent.at,
    );

    // Bob stores his own join request.
    adapter.storeJoinRequest(
      { gid, kp_ref: "kp-ref-bob-join" },
      createExtra(bob.actor.stablePubkey),
    );

    // Fetch returns both requests.
    const fetched = adapter.fetchManyPendingJoinRequests({ groups: [{ gid }] });
    expect(fetched.content).toEqual([]);
    expect(fetched.structuredContent.requests).toHaveLength(2);
    expect(fetched.structuredContent.requests[0]?.pk).toBe(
      alice.actor.stablePubkey,
    );
    expect(fetched.structuredContent.requests[0]?.kp_ref).toBe(
      "kp-ref-alice-join",
    );
    expect(fetched.structuredContent.requests[1]?.pk).toBe(
      bob.actor.stablePubkey,
    );
    expect(fetched.structuredContent.requests[1]?.kp_ref).toBe(
      "kp-ref-bob-join",
    );
  });

  test("retires a join request via the consumed ack on fetchPendingJoinRequests", async () => {
    const coordinator = new Coordinator();
    const alice = await createMemberArtifacts(createActor("alice-join-ack"));
    const bob = await createMemberArtifacts(createActor("bob-join-ack"));
    const aliceEvent = createPublicationEvent({
      pubkey: alice.actor.stablePubkey,
      secretKey: alice.actor.secretKey,
      keyPackageBase64: encodeBase64(
        encode(keyPackageEncoder, alice.keyPackage),
      ),
    });
    const bobEvent = createPublicationEvent({
      pubkey: bob.actor.stablePubkey,
      secretKey: bob.actor.secretKey,
      keyPackageBase64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
    });
    const adapter = new CoordinatorAdapter(coordinator, (requestEventId) => {
      if (requestEventId === aliceEvent.id) return aliceEvent;
      if (requestEventId === bobEvent.id) return bobEvent;
      return null;
    });
    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-alice-ack",
        kp_64: encodeBase64(encode(keyPackageEncoder, alice.keyPackage)),
      },
      createExtra(alice.actor.stablePubkey, aliceEvent.id),
    );
    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-bob-ack",
        kp_64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
      },
      createExtra(bob.actor.stablePubkey, bobEvent.id),
    );

    const gid = "group-join-ack";
    adapter.storeJoinRequest(
      { gid, kp_ref: "kp-ref-alice-ack" },
      createExtra(alice.actor.stablePubkey),
    );
    adapter.storeJoinRequest(
      { gid, kp_ref: "kp-ref-bob-ack" },
      createExtra(bob.actor.stablePubkey),
    );

    const observed = adapter.fetchManyPendingJoinRequests({
      groups: [{ gid }],
    });
    expect(observed.structuredContent.requests).toHaveLength(2);
    const aliceReq = observed.structuredContent.requests.find(
      (r) => r.pk === alice.actor.stablePubkey,
    )!;

    // Ack alice's request; only bob's remains.
    const after = adapter.fetchManyPendingJoinRequests({
      groups: [{ gid }],
      consumed: [{ gid, pk: aliceReq.pk, at: aliceReq.at }],
    });
    expect(after.structuredContent.requests).toHaveLength(1);
    expect(after.structuredContent.requests[0]?.pk).toBe(
      bob.actor.stablePubkey,
    );
  });

  test("returns fetch output shape without runtime schema parsing", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const alice = await createMemberArtifacts(createActor("alice-fetch-shape"));
    const cipherSuite = await getTestCiphersuite();
    const aliceState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-fetch-shape"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });

    const messageBytes = await createApplicationMessageBytes({
      state: aliceState,
      plaintext: "shape-check",
    });

    const posted = adapter.postGroupMessage({
      gid: "group-fetch-shape",
      msg_64: encodeBase64(messageBytes.encodedMessage),
    });

    const fetchedMessages = adapter.fetchManyGroupMessages({
      groups: [{ gid: posted.structuredContent.gid }],
    });
    const message = fetchedMessages.structuredContent.messages[0];

    expect(message).toEqual({
      cursor: 1,
      gid: posted.structuredContent.gid,
      msg_64: encodeBase64(messageBytes.encodedMessage),
      at: expect.any(Number),
    });
  });

  test("multi-group subscription replays backlog with independent cursors and streams live messages", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const alice = await createMemberArtifacts(createActor("alice-many-sub"));
    const cipherSuite = await getTestCiphersuite();
    const firstState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-many-sub-a"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });
    const secondState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-many-sub-b"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });

    const firstBacklog = await createApplicationMessageBytes({
      state: firstState,
      plaintext: "first backlog",
    });
    const secondSkipped = await createApplicationMessageBytes({
      state: secondState,
      plaintext: "second skipped",
    });
    const secondBacklog = await createApplicationMessageBytes({
      state: secondSkipped.newState,
      plaintext: "second backlog",
    });

    const firstPosted = adapter.postGroupMessage({
      gid: "alpha",
      msg_64: encodeBase64(firstBacklog.encodedMessage),
    });
    const secondSkippedPosted = adapter.postGroupMessage({
      gid: "beta",
      msg_64: encodeBase64(secondSkipped.encodedMessage),
    });
    const secondPosted = adapter.postGroupMessage({
      gid: "beta",
      msg_64: encodeBase64(secondBacklog.encodedMessage),
    });

    const writtenChunks: string[] = [];
    const stream = {
      isActive: true,
      signal: new AbortController().signal,
      async start() {},
      async write(data: string) {
        writtenChunks.push(data);
      },
      async close() {
        this.isActive = false;
      },
      async abort(_reason?: string) {
        this.isActive = false;
      },
    };

    const subscribePromise = adapter.subscribeManyGroupMessages(
      {
        groups: [
          { gid: firstPosted.structuredContent.gid, after: 0 },
          {
            gid: secondPosted.structuredContent.gid,
            after: secondSkippedPosted.structuredContent.cursor,
          },
        ],
      },
      { _meta: { stream } } as never,
    );

    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(writtenChunks.map((chunk) => JSON.parse(chunk))).toMatchObject([
      { gid: firstPosted.structuredContent.gid, cursor: 1 },
      { gid: secondPosted.structuredContent.gid, cursor: 2 },
    ]);

    const firstLive = await createApplicationMessageBytes({
      state: firstBacklog.newState,
      plaintext: "first live",
    });
    const firstLivePosted = adapter.postGroupMessage({
      gid: "alpha",
      msg_64: encodeBase64(firstLive.encodedMessage),
    });

    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stream.abort("stop multi");

    await expect(subscribePromise).resolves.toMatchObject({
      structuredContent: {
        subscribed: true,
        groups: [
          firstPosted.structuredContent.gid,
          secondPosted.structuredContent.gid,
        ],
      },
    });
    expect(writtenChunks.map((chunk) => JSON.parse(chunk))).toMatchObject([
      { gid: firstPosted.structuredContent.gid, cursor: 1 },
      { gid: secondPosted.structuredContent.gid, cursor: 2 },
      { gid: firstLivePosted.structuredContent.gid, cursor: 2 },
    ]);
    expect(coordinator.getActiveSubscriptionCount()).toBe(0);
  });

  test("multi-group subscription absorbs abort failures after session teardown", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);

    const stream = {
      isActive: true,
      signal: new AbortController().signal,
      async start() {},
      async write() {},
      async close() {
        this.isActive = false;
      },
      async abort(_reason?: string) {
        // Simulates the SDK probe-timeout race: the transport already evicted
        // the session, so publishing the abort frame rejects instead of
        // resolving. Must not become an unhandled rejection.
        this.isActive = false;
        throw new Error("No active session found for client: deadbeef");
      },
    };

    const subscribePromise = adapter.subscribeManyGroupMessages(
      { groups: [{ gid: "abort-race", after: 0 }] },
      { _meta: { stream } } as never,
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(stream.abort("Probe timeout")).resolves.toBeUndefined();
    await expect(subscribePromise).resolves.toMatchObject({
      structuredContent: { subscribed: true },
    });
    expect(coordinator.getActiveSubscriptionCount()).toBe(0);
  });

  test("writes one oversized record per open-stream write", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    coordinator.postGroupMessage({
      groupId: "single-write",
      opaqueMessage: new Uint8Array(300 * 1024),
    });
    const writes: string[] = [];
    const stream = {
      isActive: true,
      signal: new AbortController().signal,
      async start() {},
      async write(data: string) {
        writes.push(data);
        await stream.abort();
      },
      async close() {
        this.isActive = false;
      },
      async abort() {
        this.isActive = false;
      },
    };

    await adapter.subscribeManyGroupMessages(
      { groups: [{ gid: "single-write" }] },
      { _meta: { stream } } as never,
    );

    expect(writes).toHaveLength(1);
    expect(writes[0]?.endsWith("\n")).toBe(true);
    expect(JSON.parse(writes[0] ?? "{}")).toMatchObject({
      gid: "single-write",
      cursor: 1,
    });
  });

  test("multi-group subscription subscribes before backlog fetch to preserve setup-race messages", async () => {
    const coordinator = new Coordinator();
    const alice = await createMemberArtifacts(createActor("alice-many-race"));
    const cipherSuite = await getTestCiphersuite();
    const aliceState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-many-race"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });

    const firstMessage = await createApplicationMessageBytes({
      state: aliceState,
      plaintext: "multi seed",
    });

    coordinator.postGroupMessage({
      groupId: "group-many-race",
      opaqueMessage: firstMessage.encodedMessage,
    });

    let secondMessageBytes: Uint8Array | null = null;
    const originalIterateGroupMessages =
      coordinator.iterateGroupMessages.bind(coordinator);
    coordinator.iterateGroupMessages = ((input) => {
      if (input.groupId === "group-many-race" && secondMessageBytes) {
        coordinator.postGroupMessage({
          groupId: "group-many-race",
          opaqueMessage: secondMessageBytes,
        });
        secondMessageBytes = null;
      }

      return originalIterateGroupMessages(input);
    }) as typeof coordinator.iterateGroupMessages;

    const secondMessage = await createApplicationMessageBytes({
      state: firstMessage.newState,
      plaintext: "multi during setup",
    });
    secondMessageBytes = secondMessage.encodedMessage;

    const adapter = new CoordinatorAdapter(coordinator);
    const writtenChunks: string[] = [];
    const stream = {
      isActive: true,
      signal: new AbortController().signal,
      async start() {},
      async write(data: string) {
        writtenChunks.push(data);
        if (writtenChunks.length >= 2) {
          this.isActive = false;
        }
      },
      async close() {
        this.isActive = false;
      },
      async abort(_reason?: string) {
        this.isActive = false;
      },
    };

    const subscribePromise = adapter.subscribeManyGroupMessages(
      { groups: [{ gid: "group-many-race", after: 0 }] },
      { _meta: { stream } } as never,
    );

    for (
      let attempt = 0;
      attempt < 10 && writtenChunks.length < 2;
      attempt += 1
    ) {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await stream.abort();

    await expect(subscribePromise).resolves.toMatchObject({
      structuredContent: { subscribed: true, groups: ["group-many-race"] },
    });
    expect(writtenChunks).toHaveLength(2);
    expect(JSON.parse(writtenChunks[0] ?? "{}")).toMatchObject({ cursor: 1 });
    expect(JSON.parse(writtenChunks[1] ?? "{}")).toMatchObject({ cursor: 2 });
  });

  test("multi-group subscription abort cleans up all child subscriptions", async () => {
    const coordinator = new Coordinator();
    const { logger, entries } = createTestLogger();
    const adapter = new CoordinatorAdapter(
      coordinator,
      undefined,
      undefined,
      logger,
    );
    const stream = {
      isActive: true,
      signal: new AbortController().signal,
      async start() {},
      async write() {},
      async close() {
        this.isActive = false;
      },
      async abort(_reason?: string) {
        this.isActive = false;
      },
    };

    const subscribePromise = adapter.subscribeManyGroupMessages(
      {
        groups: [{ gid: "group-abort-a" }, { gid: "group-abort-b" }],
      },
      { _meta: { stream } } as never,
    );

    await Promise.resolve();
    expect(coordinator.getActiveSubscriptionCount()).toBe(1);
    await stream.abort("user stop many");

    await expect(subscribePromise).resolves.toMatchObject({
      structuredContent: {
        subscribed: true,
        groups: ["group-abort-a", "group-abort-b"],
      },
    });
    expect(coordinator.getActiveSubscriptionCount()).toBe(0);
    expect(
      entries.find((entry) => entry.bindings.type === "subscription_end")
        ?.bindings,
    ).toMatchObject({
      groupIds: ["group-abort-a", "group-abort-b"],
      groupCount: 2,
      reason: "user stop many",
    });
  });

  test("removes subscriber when the writer signal aborts (silent client disconnect)", async () => {
    const coordinator = new Coordinator();
    const { logger, entries } = createTestLogger();
    const adapter = new CoordinatorAdapter(
      coordinator,
      undefined,
      undefined,
      logger,
    );
    const controller = new AbortController();
    const stream = {
      isActive: true,
      signal: controller.signal,
      async start() {},
      async write() {},
      async close() {
        this.isActive = false;
      },
      async abort(_reason?: string) {
        this.isActive = false;
      },
    };

    const subscribePromise = adapter.subscribeManyGroupMessages(
      { groups: [{ gid: "group-signal-disconnect" }] },
      { _meta: { stream } } as never,
    );

    await Promise.resolve();
    // Simulate the SDK firing the writer signal on a silent client disconnect
    // (dispose/probe-timeout), the path the stream.abort override does not cover.
    controller.abort();

    await expect(subscribePromise).resolves.toMatchObject({
      structuredContent: {
        subscribed: true,
        groups: ["group-signal-disconnect"],
      },
    });
    expect(coordinator.getActiveSubscriptionCount()).toBe(0);

    expect(
      entries.find((entry) => entry.bindings.type === "subscription_end")
        ?.bindings,
    ).toMatchObject({
      reason: "client-disconnect",
    });
  });

  test("multi-group subscription ignores messages from unsubscribed groups", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator);
    const alice = await createMemberArtifacts(
      createActor("alice-many-isolate"),
    );
    const cipherSuite = await getTestCiphersuite();
    const subscribedState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-many-isolate-a"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });
    const otherState = await createGroup({
      context: { cipherSuite, authService: unsafeTestingAuthenticationService },
      groupId: new TextEncoder().encode("group-many-isolate-c"),
      keyPackage: alice.keyPackage,
      privateKeyPackage: alice.privateKeyPackage,
    });

    const writtenChunks: string[] = [];
    const stream = {
      isActive: true,
      signal: new AbortController().signal,
      async start() {},
      async write(data: string) {
        writtenChunks.push(data);
      },
      async close() {
        this.isActive = false;
      },
      async abort(_reason?: string) {
        this.isActive = false;
      },
    };

    const subscribePromise = adapter.subscribeManyGroupMessages(
      {
        groups: [
          { gid: "group-many-isolate-a" },
          { gid: "group-many-isolate-b" },
        ],
      },
      { _meta: { stream } } as never,
    );

    await Promise.resolve();
    expect(coordinator.getActiveSubscriptionCount()).toBe(1);

    const otherMessage = await createApplicationMessageBytes({
      state: otherState,
      plaintext: "should not cross-talk",
    });
    adapter.postGroupMessage({
      gid: "group-many-isolate-c",
      msg_64: encodeBase64(otherMessage.encodedMessage),
    });

    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writtenChunks).toHaveLength(0);

    const subscribedMessage = await createApplicationMessageBytes({
      state: subscribedState,
      plaintext: "subscribed live",
    });
    const subscribedPosted = adapter.postGroupMessage({
      gid: "group-many-isolate-a",
      msg_64: encodeBase64(subscribedMessage.encodedMessage),
    });

    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stream.abort("done isolation");

    await expect(subscribePromise).resolves.toMatchObject({
      structuredContent: { subscribed: true },
    });
    expect(writtenChunks.map((chunk) => JSON.parse(chunk))).toMatchObject([
      { gid: subscribedPosted.structuredContent.gid, cursor: 1 },
    ]);
    expect(coordinator.getActiveSubscriptionCount()).toBe(0);
  });

  test("multi-group subscription schema rejects empty group lists and malformed entries", () => {
    expect(() =>
      subscribeManyGroupMessagesInputSchema.parse({ groups: [{}] }),
    ).toThrow();
    expect(() =>
      subscribeManyGroupMessagesInputSchema.parse({ groups: [{ gid: "" }] }),
    ).toThrow();
    expect(() =>
      subscribeManyGroupMessagesInputSchema.parse({
        groups: [{ gid: "group", after: -1 }],
      }),
    ).toThrow();
    expect(
      subscribeManyGroupMessagesInputSchema.parse({
        groups: [{ gid: "group", after: 1 }],
      }),
    ).toEqual({ groups: [{ gid: "group", after: 1 }] });
  });

  test("rejects requests once the token bucket burst is exhausted", async () => {
    const coordinator = new Coordinator();
    const adapter = new CoordinatorAdapter(coordinator, undefined, {
      ...TEST_ABUSE_PROTECTION,
      rateLimit: {
        enabled: true,
        refillPerMinute: 0,
        burst: 2,
        idleTtlMs: 3_600_000,
      },
    });
    const alice = await createMemberArtifacts(createActor("alice-rate-limit"));

    expect(() =>
      adapter.assertWithinRateLimit(
        createExtra(alice.actor.stablePubkey),
        "kp_list",
      ),
    ).not.toThrow();
    expect(() =>
      adapter.assertWithinRateLimit(
        createExtra(alice.actor.stablePubkey),
        "kp_list",
      ),
    ).not.toThrow();
    expect(() =>
      adapter.assertWithinRateLimit(
        createExtra(alice.actor.stablePubkey),
        "kp_list",
      ),
    ).toThrow("Rate limit exceeded");
  });

  test("logs rate limit rejections through the injected logger", async () => {
    const coordinator = new Coordinator();
    const { logger, entries } = createTestLogger();
    const adapter = new CoordinatorAdapter(
      coordinator,
      undefined,
      {
        ...TEST_ABUSE_PROTECTION,
        rateLimit: {
          enabled: true,
          refillPerMinute: 0,
          burst: 1,
          idleTtlMs: 3_600_000,
        },
        logRejections: true,
      },
      logger,
    );
    const alice = await createMemberArtifacts(
      createActor("alice-rate-limit-log"),
    );

    adapter.assertWithinRateLimit(
      createExtra(alice.actor.stablePubkey),
      "kp_list",
    );

    expect(() =>
      adapter.assertWithinRateLimit(
        createExtra(alice.actor.stablePubkey),
        "kp_list",
      ),
    ).toThrow("Rate limit exceeded");

    expect(entries).toContainEqual({
      level: "warn",
      message: "cordn abuse protection rejection",
      bindings: {
        type: "rate_limit",
        method: "kp_list",
        clientPubkey: `${alice.actor.stablePubkey.slice(0, 12)}…`,
      },
    });
  });

  test("a rejected last-resort replacement keeps the existing package", async () => {
    const coordinator = new Coordinator();
    const actor = createActor("alice-last-resort-rejected");
    const regular = await createMemberArtifacts(actor);
    const firstLastResort = await createMemberArtifacts(actor, {
      lastResort: true,
    });
    const secondLastResort = await createMemberArtifacts(actor, {
      lastResort: true,
    });
    const events = new Map<string, ReturnType<typeof createPublicationEvent>>();
    const submit = async (kp_ref: string, member: typeof regular) => {
      const kp_64 = encodeBase64(encode(keyPackageEncoder, member.keyPackage));
      const event = createPublicationEvent({
        pubkey: actor.stablePubkey,
        secretKey: actor.secretKey,
        keyPackageBase64: kp_64,
      });
      events.set(event.id, event);
      return adapter.publishKeyPackage(
        { kp_ref, kp_64 },
        createExtra(actor.stablePubkey, event.id),
      );
    };
    const adapter = new CoordinatorAdapter(
      coordinator,
      (id) => events.get(id) ?? null,
    );

    await submit("occupied-ref", regular);
    await submit("last-resort-ref", firstLastResort);

    // The replacement inserts under an occupied ref, so the insert fails after
    // quota eviction would have removed the current last-resort package.
    await expect(submit("occupied-ref", secondLastResort)).rejects.toThrow(
      "Key package ref already published",
    );
    expect(coordinator.getKeyPackage("last-resort-ref")).not.toBeNull();
  });

  test("a failed insert keeps the last-resort package it was replacing", async () => {
    const coordinator = new Coordinator();
    const actor = createActor("alice-storage-failure");
    const oldLastResort = await createMemberArtifacts(actor, {
      lastResort: true,
    });
    const newLastResort = await createMemberArtifacts(actor, {
      lastResort: true,
    });
    const events = new Map<string, ReturnType<typeof createPublicationEvent>>();
    const adapter = new CoordinatorAdapter(
      coordinator,
      (id) => events.get(id) ?? null,
    );
    const submit = async (kp_ref: string, member: typeof oldLastResort) => {
      const kp_64 = encodeBase64(encode(keyPackageEncoder, member.keyPackage));
      const event = createPublicationEvent({
        pubkey: actor.stablePubkey,
        secretKey: actor.secretKey,
        keyPackageBase64: kp_64,
      });
      events.set(event.id, event);
      return adapter.publishKeyPackage(
        { kp_ref, kp_64 },
        createExtra(actor.stablePubkey, event.id),
      );
    };

    await submit("surviving-last-resort", oldLastResort);

    const publish = coordinator.publishKeyPackage.bind(coordinator);
    coordinator.publishKeyPackage = () => {
      throw new Error("simulated storage failure");
    };

    await expect(submit("replacement", newLastResort)).rejects.toThrow(
      "simulated storage failure",
    );
    expect(coordinator.getKeyPackage("surviving-last-resort")).not.toBeNull();

    coordinator.publishKeyPackage = publish;
  });

  test("counts retained last-resort packages against the total quota", async () => {
    const coordinator = new Coordinator();
    const actor = createActor("alice-unlimited-last-resort");
    const regular = await createMemberArtifacts(actor);
    const lastResort = await createMemberArtifacts(actor, { lastResort: true });
    const events = new Map<string, ReturnType<typeof createPublicationEvent>>();
    const adapter = new CoordinatorAdapter(
      coordinator,
      (id) => events.get(id) ?? null,
      {
        rateLimit: {
          enabled: false,
          refillPerMinute: 0,
          burst: 0,
          idleTtlMs: 0,
        },
        keyPackageQuota: { maxPerIdentity: 2, maxLastResortPerIdentity: 0 },
        logRejections: false,
      },
    );
    const submit = async (kp_ref: string, member: typeof regular) => {
      const kp_64 = encodeBase64(encode(keyPackageEncoder, member.keyPackage));
      const event = createPublicationEvent({
        pubkey: actor.stablePubkey,
        secretKey: actor.secretKey,
        keyPackageBase64: kp_64,
      });
      events.set(event.id, event);
      return adapter.publishKeyPackage(
        { kp_ref, kp_64 },
        createExtra(actor.stablePubkey, event.id),
      );
    };

    await submit("regular-ref", regular);
    await submit("last-resort-ref", lastResort);

    // A zero last-resort limit must not exempt those packages from the total.
    await expect(submit("one-too-many", lastResort)).rejects.toThrow(
      "Key package quota exceeded",
    );
    expect(
      coordinator.listKeyPackagesForIdentity(actor.stablePubkey),
    ).toHaveLength(2);
  });

  test("replaces the previous last-resort key package for the same identity", async () => {
    const coordinator = new Coordinator();
    const actor = createActor("alice-last-resort");
    const alice = await createMemberArtifacts(actor, { lastResort: true });
    const firstEvent = createPublicationEvent({
      pubkey: alice.actor.stablePubkey,
      secretKey: alice.actor.secretKey,
      keyPackageBase64: encodeBase64(
        encode(keyPackageEncoder, alice.keyPackage),
      ),
    });
    const replacement = await createMemberArtifacts(actor, {
      lastResort: true,
    });
    const replacementEvent = createPublicationEvent({
      pubkey: replacement.actor.stablePubkey,
      secretKey: replacement.actor.secretKey,
      keyPackageBase64: encodeBase64(
        encode(keyPackageEncoder, replacement.keyPackage),
      ),
    });
    const adapter = new CoordinatorAdapter(
      coordinator,
      (requestEventId) => {
        if (requestEventId === firstEvent.id) {
          return firstEvent;
        }

        if (requestEventId === replacementEvent.id) {
          return replacementEvent;
        }

        return null;
      },
      TEST_ABUSE_PROTECTION,
    );

    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-first-last-resort",
        kp_64: encodeBase64(encode(keyPackageEncoder, alice.keyPackage)),
      },
      createExtra(alice.actor.stablePubkey, firstEvent.id),
    );
    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-second-last-resort",
        kp_64: encodeBase64(encode(keyPackageEncoder, replacement.keyPackage)),
      },
      createExtra(replacement.actor.stablePubkey, replacementEvent.id),
    );

    const records = coordinator.listKeyPackagesForIdentity(
      alice.actor.stablePubkey,
    );
    expect(records).toHaveLength(1);
    expect(records[0]?.keyPackageRef).toBe("kp-ref-second-last-resort");
    expect(records[0]?.isLastResort).toBe(true);
  });

  test("rejects publishing regular key packages beyond the configured identity quota", async () => {
    const coordinator = new Coordinator();
    const actor = createActor("alice-quota");
    const alice = await createMemberArtifacts(actor);
    const bob = await createMemberArtifacts(actor);
    const firstEvent = createPublicationEvent({
      pubkey: alice.actor.stablePubkey,
      secretKey: alice.actor.secretKey,
      keyPackageBase64: encodeBase64(
        encode(keyPackageEncoder, alice.keyPackage),
      ),
    });
    const secondEvent = createPublicationEvent({
      pubkey: bob.actor.stablePubkey,
      secretKey: bob.actor.secretKey,
      keyPackageBase64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
    });
    const adapter = new CoordinatorAdapter(
      coordinator,
      (requestEventId) => {
        if (requestEventId === firstEvent.id) {
          return firstEvent;
        }

        if (requestEventId === secondEvent.id) {
          return secondEvent;
        }

        return null;
      },
      {
        ...TEST_ABUSE_PROTECTION,
        keyPackageQuota: {
          maxPerIdentity: 1,
          maxLastResortPerIdentity: 1,
        },
      },
    );

    await adapter.publishKeyPackage(
      {
        kp_ref: "kp-ref-first-regular",
        kp_64: encodeBase64(encode(keyPackageEncoder, alice.keyPackage)),
      },
      createExtra(alice.actor.stablePubkey, firstEvent.id),
    );

    await expect(
      adapter.publishKeyPackage(
        {
          kp_ref: "kp-ref-second-regular",
          kp_64: encodeBase64(encode(keyPackageEncoder, bob.keyPackage)),
        },
        createExtra(bob.actor.stablePubkey, secondEvent.id),
      ),
    ).rejects.toThrow("Key package quota exceeded");
  });
});

describe("CoordinatorAdapter live signals", () => {
  function createCaptureStream() {
    const writes: string[] = [];
    const stream = {
      writes,
      isActive: true,
      signal: new AbortController().signal,
      async start() {},
      async write(data: string) {
        writes.push(data);
      },
      async close() {
        this.isActive = false;
      },
      async abort(_reason?: string) {
        this.isActive = false;
      },
    };
    return stream;
  }

  test("validates batches atomically and enforces the decoded byte cap", async () => {
    const coordinator = new Coordinator({ cleanupIntervalMs: 0 });
    const adapter = new CoordinatorAdapter(coordinator);
    const stream = createCaptureStream();
    const subscribePromise = adapter.subscribeManyGroupMessages(
      { groups: [{ gid: "live-batch" }], include_live: true },
      { _meta: { stream } } as never,
    );
    await Promise.resolve();

    expect(() =>
      adapter.postLiveGroupMessages({
        signals: [
          { gid: "live-batch", msg_64: encodeBase64(Uint8Array.of(1)) },
          { gid: "live-batch", msg_64: "!!!" },
        ],
      }),
    ).toThrow("Invalid msg_64");

    // Schema-valid by base64 length, but decodes to 1 MiB + 2 bytes.
    const signals = [
      ...Array.from({ length: 399 }, () => ({
        gid: "live-batch",
        msg_64: encodeBase64(new Uint8Array(2622)),
      })),
      { gid: "live-batch", msg_64: encodeBase64(new Uint8Array(2400)) },
    ];
    expect(
      postLiveGroupMessagesInputSchema.safeParse({ signals }).success,
    ).toBe(true);
    expect(() => adapter.postLiveGroupMessages({ signals })).toThrow(
      "batch payload exceeds",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stream.writes).toHaveLength(0);

    const batch = adapter.postLiveGroupMessages({
      signals: [
        { gid: "live-batch", msg_64: encodeBase64(Uint8Array.of(7)) },
        { gid: "live-batch", msg_64: encodeBase64(Uint8Array.of(8)) },
      ],
    });
    expect(batch.structuredContent.signals).toHaveLength(2);
    expect(
      batch.structuredContent.signals.every(
        (signal) => signal.at === batch.structuredContent.signals[0]!.at,
      ),
    ).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 0));
    await stream.abort("done");
    await expect(subscribePromise).resolves.toMatchObject({
      structuredContent: { subscribed: true },
    });
    expect(stream.writes.map((line) => JSON.parse(line))).toEqual([
      {
        live: true,
        gid: "live-batch",
        msg_64: "Bw==",
        at: batch.structuredContent.signals[0]!.at,
      },
      {
        live: true,
        gid: "live-batch",
        msg_64: "CA==",
        at: batch.structuredContent.signals[0]!.at,
      },
    ]);
  });

  test("charges the batch inbound byte budget before decoding", async () => {
    const coordinator = new Coordinator({ cleanupIntervalMs: 0 });
    const adapter = new CoordinatorAdapter(coordinator, undefined, {
      ...TEST_ABUSE_PROTECTION,
      inboundByteRate: {
        enabled: true,
        refillPerMinute: 0,
        burst: 7,
        idleTtlMs: 0,
      },
    });

    expect(() =>
      adapter.postLiveGroupMessages({
        signals: [
          { gid: "live-bytes", msg_64: "AQ==" },
          { gid: "live-bytes", msg_64: "Ag==" },
        ],
      }),
    ).toThrow("Inbound byte budget exceeded");
  });

  test("streams live frames only to include_live subscribers as cursorless JSON lines", async () => {
    const coordinator = new Coordinator({ cleanupIntervalMs: 0 });
    const adapter = new CoordinatorAdapter(coordinator);
    const liveStream = createCaptureStream();
    const durableStream = createCaptureStream();
    const explicitFalseStream = createCaptureStream();
    const liveSubscribe = adapter.subscribeManyGroupMessages(
      { groups: [{ gid: "live-wire" }], include_live: true },
      { _meta: { stream: liveStream } } as never,
    );
    const durableSubscribe = adapter.subscribeManyGroupMessages(
      { groups: [{ gid: "live-wire" }] },
      { _meta: { stream: durableStream } } as never,
    );
    const explicitFalseSubscribe = adapter.subscribeManyGroupMessages(
      { groups: [{ gid: "live-wire" }], include_live: false },
      { _meta: { stream: explicitFalseStream } } as never,
    );
    await Promise.resolve();

    const durable = adapter.postGroupMessage({
      gid: "live-wire",
      msg_64: encodeBase64(Uint8Array.of(1)),
    });
    const live = adapter.postLiveGroupMessage({
      gid: "live-wire",
      msg_64: " K g = = ",
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    await liveStream.abort("done");
    await durableStream.abort("done");
    await explicitFalseStream.abort("done");
    await Promise.all([
      liveSubscribe,
      durableSubscribe,
      explicitFalseSubscribe,
    ]);

    expect(durable.structuredContent.cursor).toBe(1);
    expect(live.structuredContent).toMatchObject({ gid: "live-wire" });
    expect(liveStream.writes.every((line) => line.endsWith("\n"))).toBe(true);
    expect(liveStream.writes.map((line) => JSON.parse(line))).toEqual([
      {
        cursor: durable.structuredContent.cursor,
        gid: "live-wire",
        msg_64: encodeBase64(Uint8Array.of(1)),
        at: durable.structuredContent.at,
      },
      {
        live: true,
        gid: "live-wire",
        msg_64: encodeBase64(Uint8Array.of(42)),
        at: live.structuredContent.at,
      },
    ]);
    expect(durableStream.writes.map((line) => JSON.parse(line))).toEqual([
      {
        cursor: durable.structuredContent.cursor,
        gid: "live-wire",
        msg_64: encodeBase64(Uint8Array.of(1)),
        at: durable.structuredContent.at,
      },
    ]);
    expect(explicitFalseStream.writes).toEqual(durableStream.writes);
    expect(coordinator.getActiveSubscriptionCount()).toBe(0);
  });
});
