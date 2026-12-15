import { afterEach, describe, expect, test } from "vitest";
import { PrivateKeySigner } from "@contextvm/sdk";
import { connectServer } from "@cordn/server";
import { MockRelayHub } from "@cordn/test-utils";

import { CliSession } from "./session.ts";

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("CliSession live signals", () => {
  const sessions: CliSession[] = [];

  afterEach(async () => {
    await Promise.allSettled(
      sessions.splice(0).map((session) => session.disconnect()),
    );
  });

  test("coalesces due signals into one batch per coordinator client", async () => {
    const session = new CliSession({ serverPubkey: "00".repeat(32) });
    sessions.push(session);
    const batches: Array<Array<{ gid: string; msg_64: string }>> = [];
    const client = {
      PostLiveGroupMessages: async (input: {
        signals: Array<{ gid: string; msg_64: string }>;
      }) => {
        batches.push(input.signals);
        return {
          signals: input.signals.map((signal) => ({
            gid: signal.gid,
            at: 1,
          })),
        };
      },
    };
    const internal = session as unknown as {
      enqueueLiveSignals: (
        client: unknown,
        items: Array<{ gid: string; msg_64: string }>,
      ) => Promise<void>;
    };
    await Promise.all([
      internal.enqueueLiveSignals(client, [{ gid: "g1", msg_64: "AQ==" }]),
      internal.enqueueLiveSignals(client, [{ gid: "g2", msg_64: "Ag==" }]),
    ]);
    expect(batches).toEqual([
      [
        { gid: "g1", msg_64: "AQ==" },
        { gid: "g2", msg_64: "Ag==" },
      ],
    ]);
  });

  test("does not schedule live heartbeats for a failed watch", () => {
    const session = new CliSession({ serverPubkey: "00".repeat(32) });
    sessions.push(session);
    const internal = session as unknown as {
      watchHandles: Map<
        string,
        { status: string; abort: () => Promise<void>; task: Promise<void> }
      >;
      activeTyping: Set<string>;
      presenceTimers: Map<string, unknown>;
      typingTimers: Map<string, unknown>;
      schedulePresenceHeartbeat: (alias: string) => void;
      scheduleTypingHeartbeat: (alias: string) => void;
    };
    internal.watchHandles.set("demo", {
      status: "errored",
      abort: async () => undefined,
      task: Promise.resolve(),
    });
    internal.activeTyping.add("demo");
    internal.schedulePresenceHeartbeat("demo");
    internal.scheduleTypingHeartbeat("demo");
    expect(internal.presenceTimers.size).toBe(0);
    expect(internal.typingTimers.size).toBe(0);
  });

  test("exchange presence, typing, and call signals end to end and keep durable state clean", async () => {
    const relayHub = new MockRelayHub();
    const serverSigner = new PrivateKeySigner();
    const serverPubkey = await serverSigner.getPublicKey();
    const server = await connectServer({
      signer: serverSigner,
      relayHandler: relayHub.createRelayHandler(),
    });

    try {
      const alice = new CliSession({
        serverPubkey,
        relayHandler: relayHub.createRelayHandler(),
      });
      const bob = new CliSession({
        serverPubkey,
        relayHandler: relayHub.createRelayHandler(),
      });
      sessions.push(alice, bob);

      await alice.generateKeyPackage("alice-main");
      await bob.generateKeyPackage("bob-main");
      await alice.createGroup("demo", { keyPackageAlias: "alice-main" });
      const invitation = await alice.addMember("demo", bob.stablePubkey);
      await alice.syncGroup("demo");
      await bob.fetchWelcomes();
      await bob.acceptWelcome(invitation.keyPackageReference, "demo");

      const bobLiveEvents: number[] = [];
      bob.onLiveEvent(() => bobLiveEvents.push(Date.now()));

      await bob.watchGroup("demo");
      await alice.sendMessage("demo", "warmup");
      await waitForCondition(() =>
        bob
          .listMessages("demo")
          .some((message) => message.content === "warmup"),
      );

      await alice.watchGroup("demo");
      await waitForCondition(
        () =>
          bob.getLiveState("demo").members[alice.stablePubkey]?.online === true,
      );

      await alice.setTyping("demo", true);
      await waitForCondition(
        () =>
          bob.getLiveState("demo").members[alice.stablePubkey]?.typing === true,
      );
      await alice.setTyping("demo", false);
      await waitForCondition(
        () =>
          bob.getLiveState("demo").members[alice.stablePubkey]?.typing !== true,
      );

      await alice.joinCall("demo", "call-1");
      await waitForCondition(
        () =>
          bob
            .getLiveState("demo")
            .callParticipants["call-1"]?.includes(alice.stablePubkey) === true,
      );
      await alice.leaveCall("demo", "call-1");
      await waitForCondition(
        () => bob.getLiveState("demo").callParticipants["call-1"] === undefined,
      );

      await alice.unwatchGroup("demo");
      await waitForCondition(
        () =>
          bob.getLiveState("demo").members[alice.stablePubkey] === undefined,
      );
      expect(bobLiveEvents.length).toBeGreaterThan(0);
      expect(
        bob.listMessages("demo").map((message) => message.content),
      ).toEqual(["warmup"]);
    } finally {
      await Promise.allSettled(
        sessions.map((session) => session.unwatchGroup("demo")),
      );
      await server.transport.close();
    }
  });
});
