import { describe, expect, test } from "vitest";

import {
  fetchManyGroupMessagesInputSchema,
  fetchManyPendingJoinRequestsInputSchema,
  fetchPendingWelcomesInputSchema,
  listAvailableKeyPackagesInputSchema,
  MAX_COORDINATOR_ACKS_PER_REQUEST,
  MAX_COORDINATOR_GROUPS_PER_REQUEST,
  MAX_COORDINATOR_IDENTIFIER_CHARS,
  MAX_COORDINATOR_KEY_PACKAGE_BYTES,
  MAX_COORDINATOR_LIVE_BATCH_SIGNALS,
  MAX_COORDINATOR_LIVE_BATCH_BYTES,
  MAX_COORDINATOR_MLS_PAYLOAD_BYTES,
  MAX_COORDINATOR_PAGE_LIMIT,
  MAX_COORDINATOR_SEARCH_PUBKEYS_PER_REQUEST,
  liveGroupMessageSchema,
  postGroupMessageInputSchema,
  postLiveGroupMessageInputSchema,
  postLiveGroupMessagesInputSchema,
  publishKeyPackageInputSchema,
  storeWelcomeInputSchema,
  subscribeManyGroupMessagesInputSchema,
} from "./contracts.ts";

const base64OfLength = (bytes: number) =>
  Buffer.alloc(bytes, 1).toString("base64");

describe("coordinator input bounds", () => {
  // The encoded-character ceiling is a coarse pre-check: base64 of n and n+1
  // bytes can share a length, so the decoded-byte limit is enforced by the
  // payload decoders. These assertions cover the coarse bound only.
  test("accepts a 561 KB MLS record and rejects clearly oversized payloads", () => {
    expect(
      postGroupMessageInputSchema.safeParse({
        gid: "group",
        msg_64: base64OfLength(561_358),
      }).success,
    ).toBe(true);
    expect(
      postGroupMessageInputSchema.safeParse({
        gid: "group",
        msg_64: base64OfLength(MAX_COORDINATOR_MLS_PAYLOAD_BYTES),
      }).success,
    ).toBe(true);
    expect(
      postGroupMessageInputSchema.safeParse({
        gid: "group",
        msg_64: base64OfLength(MAX_COORDINATOR_MLS_PAYLOAD_BYTES + 1024),
      }).success,
    ).toBe(false);
    expect(
      storeWelcomeInputSchema.safeParse({
        target_pk: "pk",
        kp_ref: "ref",
        welcome_64: base64OfLength(MAX_COORDINATOR_MLS_PAYLOAD_BYTES + 1024),
      }).success,
    ).toBe(false);
    expect(
      publishKeyPackageInputSchema.safeParse({
        kp_ref: "ref",
        kp_64: base64OfLength(MAX_COORDINATOR_KEY_PACKAGE_BYTES + 1024),
      }).success,
    ).toBe(false);
  });

  test("bounds page limits, ack arrays, and group fan-out", () => {
    expect(
      listAvailableKeyPackagesInputSchema.safeParse({
        limit: MAX_COORDINATOR_PAGE_LIMIT,
      }).success,
    ).toBe(true);
    expect(
      listAvailableKeyPackagesInputSchema.safeParse({
        limit: MAX_COORDINATOR_PAGE_LIMIT + 1,
      }).success,
    ).toBe(false);
    expect(
      fetchPendingWelcomesInputSchema.safeParse({
        consumed: Array.from(
          { length: MAX_COORDINATOR_ACKS_PER_REQUEST + 1 },
          (_, at) => ({ kp_ref: "ref", at }),
        ),
      }).success,
    ).toBe(false);
    expect(
      fetchManyGroupMessagesInputSchema.safeParse({
        groups: Array.from(
          { length: MAX_COORDINATOR_GROUPS_PER_REQUEST + 1 },
          (_, index) => ({ gid: `group-${index}` }),
        ),
      }).success,
    ).toBe(false);
    expect(
      fetchManyPendingJoinRequestsInputSchema.safeParse({
        groups: [{ gid: "group" }],
        consumed: [
          {
            gid: "g".repeat(MAX_COORDINATOR_IDENTIFIER_CHARS + 1),
            pk: "pk",
            at: 1,
          },
        ],
      }).success,
    ).toBe(false);
  });

  test("bounds key package search identities", () => {
    expect(
      listAvailableKeyPackagesInputSchema.safeParse({ search: ["a"] }).success,
    ).toBe(true);
    expect(
      listAvailableKeyPackagesInputSchema.safeParse({
        search: Array.from(
          { length: MAX_COORDINATOR_SEARCH_PUBKEYS_PER_REQUEST },
          () => "pk",
        ),
      }).success,
    ).toBe(true);
    expect(
      listAvailableKeyPackagesInputSchema.safeParse({ search: [] }).success,
    ).toBe(false);
    expect(
      listAvailableKeyPackagesInputSchema.safeParse({
        search: Array.from(
          { length: MAX_COORDINATOR_SEARCH_PUBKEYS_PER_REQUEST + 1 },
          () => "pk",
        ),
      }).success,
    ).toBe(false);
    // A filtered continuation is still a bounded page.
    expect(
      listAvailableKeyPackagesInputSchema.safeParse({
        search: ["pk"],
        cursor: "1:2",
        limit: 1,
      }).success,
    ).toBe(true);
  });

  test("rejects duplicate groups and cursors without a limit", () => {
    const groups = [{ gid: "alpha" }, { gid: "alpha" }];

    expect(
      fetchManyGroupMessagesInputSchema.safeParse({ groups, limit: 5 }).success,
    ).toBe(false);
    expect(
      fetchManyPendingJoinRequestsInputSchema.safeParse({ groups, limit: 5 })
        .success,
    ).toBe(false);
    expect(
      fetchManyGroupMessagesInputSchema.safeParse({ groups: [{ gid: "a" }] })
        .success,
    ).toBe(true);
    expect(
      listAvailableKeyPackagesInputSchema.safeParse({ cursor: "1" }).success,
    ).toBe(false);
    expect(
      listAvailableKeyPackagesInputSchema.safeParse({ cursor: "1", limit: 1 })
        .success,
    ).toBe(true);
    expect(
      fetchPendingWelcomesInputSchema.safeParse({ cursor: "1" }).success,
    ).toBe(false);
    expect(
      fetchPendingWelcomesInputSchema.safeParse({
        cursor: "1:2",
        limit: 1,
        consumed: [{ kp_ref: "ref", at: 1 }],
      }).success,
    ).toBe(false);
    expect(
      fetchManyPendingJoinRequestsInputSchema.safeParse({
        groups: [{ gid: "a", cursor: "1" }],
      }).success,
    ).toBe(false);
    expect(
      fetchManyGroupMessagesInputSchema.safeParse({
        groups: [{ gid: "a", before: 2 }],
      }).success,
    ).toBe(false);
    expect(
      fetchManyGroupMessagesInputSchema.safeParse({
        groups: [{ gid: "a", before: 2 }],
        limit: 1,
      }).success,
    ).toBe(true);
  });
});

describe("live signal contracts", () => {
  test("bounds batches, allows duplicate groups, and caps combined payload", () => {
    const signal = { gid: "group", msg_64: base64OfLength(4) };
    expect(
      postLiveGroupMessagesInputSchema.safeParse({
        signals: [signal, signal],
      }).success,
    ).toBe(true);
    expect(
      postLiveGroupMessagesInputSchema.safeParse({ signals: [] }).success,
    ).toBe(false);
    expect(
      postLiveGroupMessagesInputSchema.safeParse({
        signals: Array.from(
          { length: MAX_COORDINATOR_LIVE_BATCH_SIGNALS + 1 },
          () => signal,
        ),
      }).success,
    ).toBe(false);

    const half = { gid: "group", msg_64: base64OfLength(700_000) };
    expect(
      postLiveGroupMessagesInputSchema.safeParse({ signals: [half, half] })
        .success,
    ).toBe(false);
    expect(
      postLiveGroupMessagesInputSchema.safeParse({
        signals: [
          {
            gid: "group",
            msg_64: base64OfLength(MAX_COORDINATOR_LIVE_BATCH_BYTES),
          },
        ],
      }).success,
    ).toBe(true);
    expect(postLiveGroupMessageInputSchema.safeParse(signal).success).toBe(
      true,
    );
  });

  test("include_live is an optional boolean and live frames carry no cursor", () => {
    expect(
      subscribeManyGroupMessagesInputSchema.parse({ groups: [{ gid: "g" }] }),
    ).toEqual({ groups: [{ gid: "g" }] });
    expect(
      subscribeManyGroupMessagesInputSchema.parse({
        groups: [{ gid: "g" }],
        include_live: true,
      }),
    ).toEqual({ groups: [{ gid: "g" }], include_live: true });
    expect(
      subscribeManyGroupMessagesInputSchema.safeParse({
        groups: [{ gid: "g" }],
        include_live: "yes",
      }).success,
    ).toBe(false);

    const frame = liveGroupMessageSchema.parse({
      live: true,
      gid: "g",
      msg_64: "AAEC",
      at: 1,
    });
    expect(frame).toEqual({ live: true, gid: "g", msg_64: "AAEC", at: 1 });
  });
});
