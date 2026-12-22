import { describe, expect, test, vi } from "vitest";

import { CliSession } from "./session.ts";
import type { CoordinatorClientRegistry } from "./coordinatorRegistry.ts";

/** Private-registry access for unit tests that post without a live
 *  coordinator: a single-member group seals and stores locally, so only the
 *  two coordinator calls on the send path need standing in for. */
function stubCoordinator(session: CliSession): {
  PostGroupMessage: ReturnType<typeof vi.fn>;
} {
  const PostGroupMessage = vi
    .fn()
    .mockImplementation(async ({ gid }: { gid: string }) => ({
      cursor: 1,
      gid,
      at: 1,
    }));
  const registry = (
    session as unknown as { coordinatorRegistry: CoordinatorClientRegistry }
  ).coordinatorRegistry;
  vi.spyOn(registry, "getClient").mockReturnValue({
    PostGroupMessage,
    FetchManyGroupMessages: vi.fn().mockResolvedValue({ messages: [] }),
  } as never);
  return { PostGroupMessage };
}

async function openGroup(): Promise<CliSession> {
  const session = new CliSession({ serverPubkey: "11".repeat(32) });
  await session.generateKeyPackage("writer", { localOnly: true });
  await session.createGroup("demo", { keyPackageAlias: "writer" });
  stubCoordinator(session);
  return session;
}

describe("CliSession.sendMessage", () => {
  test("sends a plain kind-9 message with no tags when no options are given", async () => {
    const session = await openGroup();

    const stored = await session.sendMessage("demo", "hello");

    expect(stored.kind).toBe(9);
    expect(stored.tags).toEqual([]);
    expect(stored.content).toBe("hello");
    expect(stored.sender).toBe(session.stablePubkey);
    await session.disconnect();
  });

  test("shapes the inner event with the kind and tags it is given", async () => {
    const session = await openGroup();

    const target = await session.sendMessage("demo", "hello");
    const reaction = await session.sendMessage("demo", "+", {
      kind: 7,
      tags: [
        ["e", target.id],
        ["p", session.stablePubkey],
        ["k", "9"],
      ],
    });

    expect(reaction.kind).toBe(7);
    expect(reaction.tags).toEqual([
      ["e", target.id],
      ["p", session.stablePubkey],
      ["k", "9"],
    ]);
    expect(reaction.content).toBe("+");
    // The envelope the id commits to carries them, not just the stored copy.
    expect(session.listMessages("demo").at(-1)).toMatchObject({
      id: reaction.id,
      kind: 7,
    });
    await session.disconnect();
  });

  test("takes each half of the options independently", async () => {
    const session = await openGroup();

    const tagged = await session.sendMessage("demo", "hi @someone", {
      tags: [["p", "22".repeat(32)]],
    });
    expect(tagged.kind).toBe(9);
    expect(tagged.tags).toEqual([["p", "22".repeat(32)]]);

    const kinded = await session.sendMessage("demo", "", { kind: 5 });
    expect(kinded.kind).toBe(5);
    expect(kinded.tags).toEqual([]);
    await session.disconnect();
  });

  test("keeps the third parameter feature-detectable via sendMessage.length", () => {
    // A caller on an older @cordn/cli has no options argument to pass, so it
    // branches on the arity instead of the version. A default value for
    // `options` would drop this to 2 and silently disable that path.
    expect(CliSession.prototype.sendMessage.length).toBe(3);
  });
});
