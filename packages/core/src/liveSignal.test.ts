import { describe, expect, test } from "vitest";
import {
  createGroup,
  defaultCredentialTypes,
  generateKeyPackage,
  getCiphersuiteImpl,
  nobleCryptoProvider,
  unsafeTestingAuthenticationService,
  type CiphersuiteImpl,
  type ClientState,
} from "ts-mls";

import {
  LIVE_SIGNAL_KIND_PRESENCE,
  LIVE_SIGNAL_LABEL,
  computeLiveSignalEventId,
  openLiveSignal,
  parseLiveSignal,
  parseLiveSignalEnvelope,
  signLiveSignal,
  type LiveSignal,
  type LiveSignalInput,
} from "./liveSignal.ts";
import { openGroupPayload, sealGroupPayload } from "./groupPayload.ts";
import { LiveSignalState } from "./liveSignalState.ts";

const PUBKEY = "aa".repeat(32);
const OTHER_PUBKEY = "bb".repeat(32);
const encoder = new TextEncoder();

async function createSoloGroup(
  groupId: string,
  stablePubkey = PUBKEY,
  cipherSuite?: CiphersuiteImpl,
): Promise<{ state: ClientState; cipherSuite: CiphersuiteImpl }> {
  const cs =
    cipherSuite ??
    (await getCiphersuiteImpl(
      "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
      nobleCryptoProvider,
    ));
  const generated = await generateKeyPackage({
    credential: {
      credentialType: defaultCredentialTypes.basic,
      identity: encoder.encode(stablePubkey),
    },
    cipherSuite: cs,
  });
  const state = await createGroup({
    context: {
      cipherSuite: cs,
      authService: unsafeTestingAuthenticationService,
    },
    groupId: encoder.encode(groupId),
    keyPackage: generated.publicPackage,
    privateKeyPackage: generated.privatePackage,
  });
  return { state, cipherSuite: cs };
}

function makeSignal(
  overrides: Partial<LiveSignal> & {
    pubkey?: string;
    id?: string;
    session?: string;
    state?: string;
    kind?: 20000 | 20001 | 20002;
    call?: string;
  } = {},
): LiveSignal {
  const kind = overrides.kind ?? 20000;
  const envelope = {
    id: overrides.id ?? `id-${Math.random()}`,
    pubkey: overrides.pubkey ?? OTHER_PUBKEY,
    created_at: 1,
    kind,
    tags: [],
    content: "",
    mls_sig: "AA==",
  };
  const base = {
    envelope,
    gid: "g",
    session: overrides.session ?? "session-1",
  };
  if (kind === 20001) {
    return {
      ...base,
      kind,
      state: (overrides.state as "start" | "stop") ?? "start",
    };
  }
  if (kind === 20002) {
    return {
      ...base,
      kind,
      call: overrides.call ?? "call-1",
      state: (overrides.state as "join" | "leave") ?? "join",
    };
  }
  return {
    ...base,
    kind,
    state: (overrides.state as "online" | "offline") ?? "online",
  };
}

describe("live signal envelope and crypto", () => {
  test("round-trips a signed sealed signal and validates id and signature", async () => {
    const { state, cipherSuite } = await createSoloGroup("g1");
    const signal: LiveSignalInput = {
      kind: LIVE_SIGNAL_KIND_PRESENCE,
      session: "sess",
      state: "online",
    };
    const signed = await signLiveSignal({
      state,
      cipherSuite,
      gid: "g1",
      pubkey: PUBKEY,
      signal,
      createdAt: 123,
    });

    const opened = await openLiveSignal({
      state,
      cipherSuite,
      msgBase64: signed.msgBase64,
      gid: "g1",
    });
    expect(opened).toMatchObject({
      kind: 20000,
      gid: "g1",
      session: "sess",
      state: "online",
      envelope: { id: signed.envelope.id, pubkey: PUBKEY },
    });
    expect(computeLiveSignalEventId(signed.envelope)).toBe(signed.envelope.id);

    // Wrong group and wrong epoch cannot open or verify.
    await expect(
      openLiveSignal({
        state,
        cipherSuite,
        msgBase64: signed.msgBase64,
        gid: "other",
      }),
    ).rejects.toThrow("gid mismatch");
    const other = await createSoloGroup("g1", OTHER_PUBKEY);
    await expect(
      openLiveSignal({
        state: other.state,
        cipherSuite,
        msgBase64: signed.msgBase64,
        gid: "g1",
      }),
    ).rejects.toThrow();
  });

  test("rejects tampered signature, unknown member, wrong kind range, and duplicate tags", async () => {
    const { state, cipherSuite } = await createSoloGroup("g1");
    const signed = await signLiveSignal({
      state,
      cipherSuite,
      gid: "g1",
      pubkey: PUBKEY,
      signal: { kind: 20001, session: "s", state: "start" },
    });
    const tamperedEnvelope = {
      ...signed.envelope,
      pubkey: OTHER_PUBKEY,
      id: computeLiveSignalEventId({
        ...signed.envelope,
        pubkey: OTHER_PUBKEY,
      }),
    };
    await expect(
      openLiveSignal({
        state,
        cipherSuite,
        msgBase64: await sealGroupPayload({
          state,
          cipherSuite,
          plaintext: encoder.encode(JSON.stringify(tamperedEnvelope)),
        }),
        gid: "g1",
      }),
    ).rejects.toThrow("Invalid live signal signature");

    const durableKind = {
      ...signed.envelope,
      kind: 9,
    };
    durableKind.id = computeLiveSignalEventId(durableKind);
    expect(parseLiveSignalEnvelope(durableKind).kind).toBe(9);
    expect(() =>
      parseLiveSignal(encoder.encode(JSON.stringify(durableKind)), "g1"),
    ).toThrow("reserved range");
    const payload = await sealGroupPayload({
      state,
      cipherSuite,
      plaintext: encoder.encode(JSON.stringify(signed.envelope)),
    });
    expect(
      await openGroupPayload({
        state,
        cipherSuite,
        payloadBase64: payload,
      }),
    ).toBeInstanceOf(Uint8Array);

    // A validly hashed envelope with an unknown reserved kind is ignored.
    const unknown = {
      ...signed.envelope,
      kind: 20003,
      id: "0".repeat(64),
    };
    const unknownHash = computeLiveSignalEventId(unknown);
    const unknownEnvelope = { ...unknown, id: unknownHash };
    const resealedUnknown = await sealGroupPayload({
      state,
      cipherSuite,
      plaintext: encoder.encode(JSON.stringify(unknownEnvelope)),
    });
    expect(
      await openLiveSignal({
        state,
        cipherSuite,
        msgBase64: resealedUnknown,
        gid: "g1",
      }),
    ).toBeNull();

    const duplicateTagEnvelope = parseLiveSignalEnvelope({
      ...signed.envelope,
      tags: [...signed.envelope.tags, ["g", "g1"]],
      id: computeLiveSignalEventId({
        ...signed.envelope,
        tags: [...signed.envelope.tags, ["g", "g1"]],
      }),
    });
    expect(() =>
      parseLiveSignal(
        encoder.encode(JSON.stringify(duplicateTagEnvelope)),
        "g1",
      ),
    ).toThrow("exactly one g tag");
    expect(LIVE_SIGNAL_LABEL).toBe("cordn-live-signal-v1");
  });

  test("bounds live sessions per member", () => {
    const state = new LiveSignalState({ localPubkey: PUBKEY });
    const now = 1_000_000;
    for (let index = 0; index < 80; index += 1) {
      state.apply(
        makeSignal({
          id: `call-${index}`,
          pubkey: OTHER_PUBKEY,
          session: `session-${index}`,
          kind: 20002,
          call: `call-${index}`,
          state: "join",
        }),
        now,
      );
    }
    const calls = state.snapshot(now).members[OTHER_PUBKEY]?.calls ?? [];
    expect(calls).toHaveLength(64);
    expect(calls).toContain("call-0");
    expect(calls).toContain("call-63");
    expect(calls).not.toContain("call-64");
    expect(
      state.apply(
        makeSignal({
          id: "call-overflow",
          pubkey: OTHER_PUBKEY,
          session: "session-80",
          kind: 20002,
          call: "call-80",
          state: "join",
        }),
        now,
      ),
    ).toBe(false);
  });

  test("state engine expires leases, dedupes ids, ignores self, and counts call participants", () => {
    const state = new LiveSignalState({ localPubkey: PUBKEY });
    const now = 1_000_000;
    expect(state.apply(makeSignal({ id: "own", pubkey: PUBKEY }), now)).toBe(
      false,
    );
    expect(
      state.apply(makeSignal({ id: "a-online", pubkey: OTHER_PUBKEY }), now),
    ).toBe(true);
    expect(
      state.apply(makeSignal({ id: "a-online", pubkey: OTHER_PUBKEY }), now),
    ).toBe(false);
    expect(
      state.apply(
        makeSignal({
          id: "a-join",
          pubkey: OTHER_PUBKEY,
          kind: 20002,
          call: "call-1",
          state: "join",
        }),
        now,
      ),
    ).toBe(true);
    expect(
      state.apply(
        makeSignal({
          id: "a-session2-typing",
          pubkey: OTHER_PUBKEY,
          session: "session-2",
          kind: 20001,
          state: "start",
        }),
        now,
      ),
    ).toBe(true);

    expect(state.snapshot(now)).toEqual({
      members: {
        [OTHER_PUBKEY]: {
          online: true,
          typing: true,
          calls: ["call-1"],
        },
      },
      callParticipants: { "call-1": [OTHER_PUBKEY] },
    });
    expect(state.snapshot(now + 31_000).members[OTHER_PUBKEY]?.typing).toBe(
      false,
    );
    expect(state.snapshot(now + 91_000)).toEqual({
      members: {},
      callParticipants: {},
    });

    expect(
      state.apply(
        makeSignal({
          id: "a-offline",
          pubkey: OTHER_PUBKEY,
          state: "offline",
        }),
        now + 10,
      ),
    ).toBe(true);
    expect(
      state.apply(
        makeSignal({
          id: "a-leave",
          pubkey: OTHER_PUBKEY,
          kind: 20002,
          call: "call-1",
          state: "leave",
        }),
        now + 10,
      ),
    ).toBe(true);
    state.expire(now + 31_000);
    expect(state.snapshot(now + 31_000)).toEqual({
      members: {},
      callParticipants: {},
    });
  });
});
