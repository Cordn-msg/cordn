import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  defaultCredentialTypes,
  getGroupMembers,
  getOwnSignatureKeyPair,
  type ClientState,
  type CredentialBasic,
  type CiphersuiteImpl,
} from "ts-mls";

import { decodeBase64, encodeBase64 } from "./base64.ts";
import { openGroupPayload, sealGroupPayload } from "./groupPayload.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const LIVE_SIGNAL_KIND_PRESENCE = 20000;
export const LIVE_SIGNAL_KIND_TYPING = 20001;
export const LIVE_SIGNAL_KIND_CALL = 20002;
export const LIVE_SIGNAL_KIND_MIN = 20000;
export const LIVE_SIGNAL_KIND_MAX = 29999;
export const LIVE_SIGNAL_LABEL = "cordn-live-signal-v1";
export const LIVE_SIGNAL_SESSION_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const LIVE_SIGNAL_MAX_CALL_CHARS = 256;

export type LiveSignalInput =
  | {
      kind: typeof LIVE_SIGNAL_KIND_PRESENCE;
      session: string;
      state: "online" | "offline";
    }
  | {
      kind: typeof LIVE_SIGNAL_KIND_TYPING;
      session: string;
      state: "start" | "stop";
    }
  | {
      kind: typeof LIVE_SIGNAL_KIND_CALL;
      session: string;
      call: string;
      state: "join" | "leave";
    };

export interface LiveSignalEnvelope {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  mls_sig: string;
}

interface ParsedEnvelopeBase {
  envelope: LiveSignalEnvelope;
  gid: string;
  session: string;
}

export type LiveSignal =
  | (ParsedEnvelopeBase & {
      kind: typeof LIVE_SIGNAL_KIND_PRESENCE;
      state: "online" | "offline";
    })
  | (ParsedEnvelopeBase & {
      kind: typeof LIVE_SIGNAL_KIND_TYPING;
      state: "start" | "stop";
    })
  | (ParsedEnvelopeBase & {
      kind: typeof LIVE_SIGNAL_KIND_CALL;
      call: string;
      state: "join" | "leave";
    });

function varLenEncode(data: Uint8Array): Uint8Array {
  const len = data.length;
  let header: Uint8Array;
  if (len < 64) {
    header = Uint8Array.of(len);
  } else if (len < 16384) {
    header = Uint8Array.of(0x40 | ((len >> 8) & 0x3f), len & 0xff);
  } else {
    if (len >= 0x40000000) {
      throw new Error("Live signal signature content too large");
    }
    header = Uint8Array.of(
      0x80 | ((len >> 24) & 0x3f),
      (len >> 16) & 0xff,
      (len >> 8) & 0xff,
      len & 0xff,
    );
  }
  const out = new Uint8Array(header.length + data.length);
  out.set(header, 0);
  out.set(data, header.length);
  return out;
}

function labeledSignatureContent(
  label: string,
  content: Uint8Array,
): Uint8Array {
  const labelBytes = encoder.encode(`MLS 1.0 ${label}`);
  const encodedLabel = varLenEncode(labelBytes);
  const encodedContent = varLenEncode(content);
  const out = new Uint8Array(encodedLabel.length + encodedContent.length);
  out.set(encodedLabel, 0);
  out.set(encodedContent, encodedLabel.length);
  return out;
}

export function computeLiveSignalEventId(input: {
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}): string {
  const serialized = JSON.stringify([
    0,
    input.pubkey,
    input.created_at,
    input.kind,
    input.tags,
    input.content,
  ]);
  return bytesToHex(sha256(encoder.encode(serialized)));
}

function validateInput(input: LiveSignalInput): void {
  if (!LIVE_SIGNAL_SESSION_PATTERN.test(input.session)) {
    throw new Error("Invalid live signal session");
  }
  if (input.kind === LIVE_SIGNAL_KIND_CALL) {
    if (
      input.call.length === 0 ||
      input.call.length > LIVE_SIGNAL_MAX_CALL_CHARS
    ) {
      throw new Error("Invalid live signal call id");
    }
  }
}

export function liveSignalTags(
  gid: string,
  input: LiveSignalInput,
): string[][] {
  validateInput(input);
  if (input.kind === LIVE_SIGNAL_KIND_CALL) {
    return [
      ["g", gid],
      ["session", input.session],
      ["call", input.call],
      ["state", input.state],
    ];
  }
  return [
    ["g", gid],
    ["session", input.session],
    ["state", input.state],
  ];
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseLiveSignalEnvelope(value: unknown): LiveSignalEnvelope {
  if (!isPlainObject(value)) {
    throw new Error("Invalid live signal envelope");
  }
  if ("sig" in value) {
    throw new Error("Live signal envelope must not include sig");
  }
  const { id, pubkey, created_at, kind, tags, content, mls_sig } = value;
  if (
    typeof id !== "string" ||
    typeof pubkey !== "string" ||
    typeof created_at !== "number" ||
    !Number.isInteger(created_at) ||
    typeof kind !== "number" ||
    !Number.isInteger(kind) ||
    !Array.isArray(tags) ||
    !tags.every(isStringArray) ||
    typeof content !== "string" ||
    typeof mls_sig !== "string" ||
    mls_sig.length === 0
  ) {
    throw new Error("Invalid live signal envelope");
  }

  const envelope: LiveSignalEnvelope = {
    id,
    pubkey,
    created_at,
    kind,
    tags,
    content,
    mls_sig,
  };
  if (computeLiveSignalEventId(envelope) !== id) {
    throw new Error("Live signal envelope id mismatch");
  }
  return envelope;
}

function scalarTag(tags: string[][], name: string): string {
  const matches = tags.filter((tag) => tag[0] === name);
  if (matches.length !== 1) {
    throw new Error(`Live signal requires exactly one ${name} tag`);
  }
  const tag = matches[0]!;
  if (tag.length !== 2) {
    throw new Error(`Live signal ${name} tag must have exactly two elements`);
  }
  return tag[1]!;
}

function parseKnownSignal(
  envelope: LiveSignalEnvelope,
  gid: string,
): LiveSignal | null {
  if (
    envelope.kind < LIVE_SIGNAL_KIND_MIN ||
    envelope.kind > LIVE_SIGNAL_KIND_MAX
  ) {
    throw new Error("Live signal kind must be in the reserved range");
  }
  if (
    envelope.kind !== LIVE_SIGNAL_KIND_PRESENCE &&
    envelope.kind !== LIVE_SIGNAL_KIND_TYPING &&
    envelope.kind !== LIVE_SIGNAL_KIND_CALL
  ) {
    return null;
  }

  const signalGid = scalarTag(envelope.tags, "g");
  if (signalGid !== gid) {
    throw new Error("Live signal gid mismatch");
  }
  const session = scalarTag(envelope.tags, "session");
  if (!LIVE_SIGNAL_SESSION_PATTERN.test(session)) {
    throw new Error("Invalid live signal session");
  }
  const state = scalarTag(envelope.tags, "state");

  if (envelope.kind === LIVE_SIGNAL_KIND_PRESENCE) {
    if (state !== "online" && state !== "offline") {
      throw new Error("Invalid presence state");
    }
    return { envelope, gid: signalGid, session, kind: envelope.kind, state };
  }
  if (envelope.kind === LIVE_SIGNAL_KIND_TYPING) {
    if (state !== "start" && state !== "stop") {
      throw new Error("Invalid typing state");
    }
    return { envelope, gid: signalGid, session, kind: envelope.kind, state };
  }

  const call = scalarTag(envelope.tags, "call");
  if (call.length === 0 || call.length > LIVE_SIGNAL_MAX_CALL_CHARS) {
    throw new Error("Invalid live signal call id");
  }
  if (state !== "join" && state !== "leave") {
    throw new Error("Invalid call presence state");
  }
  return {
    envelope,
    gid: signalGid,
    session,
    call,
    kind: envelope.kind,
    state,
  };
}

export function parseLiveSignal(
  bytes: Uint8Array,
  gid: string,
): {
  envelope: LiveSignalEnvelope;
  signal: LiveSignal | null;
} {
  const parsed: unknown = JSON.parse(decoder.decode(bytes));
  const envelope = parseLiveSignalEnvelope(parsed);
  return { envelope, signal: parseKnownSignal(envelope, gid) };
}

function memberSignatureKey(
  state: ClientState,
  stablePubkey: string,
): Uint8Array | undefined {
  for (const leaf of getGroupMembers(state)) {
    const credential = leaf.credential;
    if (
      credential.credentialType !== defaultCredentialTypes.basic ||
      !("identity" in credential)
    ) {
      continue;
    }
    try {
      if (
        decoder.decode((credential as CredentialBasic).identity) ===
        stablePubkey
      ) {
        return leaf.signaturePublicKey;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function createLiveSignalEnvelope(params: {
  state: ClientState;
  cipherSuite: CiphersuiteImpl;
  gid: string;
  pubkey: string;
  signal: LiveSignalInput;
  content?: string;
  createdAt?: number;
}): Promise<LiveSignalEnvelope> {
  const tags = liveSignalTags(params.gid, params.signal);
  const base = {
    pubkey: params.pubkey,
    created_at: params.createdAt ?? Math.floor(Date.now() / 1000),
    kind: params.signal.kind,
    tags,
    content: params.content ?? "",
  };
  const id = computeLiveSignalEventId(base);
  const keyPair = getOwnSignatureKeyPair(params.state);
  const signedContent = encoder.encode(JSON.stringify([params.gid, id]));
  const signature = await params.cipherSuite.signature.sign(
    keyPair.signKey,
    labeledSignatureContent(LIVE_SIGNAL_LABEL, signedContent),
  );
  return { id, ...base, mls_sig: encodeBase64(signature) };
}

export async function signLiveSignal(params: {
  state: ClientState;
  cipherSuite: CiphersuiteImpl;
  gid: string;
  pubkey: string;
  signal: LiveSignalInput;
  content?: string;
  createdAt?: number;
}): Promise<{ envelope: LiveSignalEnvelope; msgBase64: string }> {
  const envelope = await createLiveSignalEnvelope(params);
  const msgBase64 = await sealGroupPayload({
    state: params.state,
    cipherSuite: params.cipherSuite,
    plaintext: encoder.encode(JSON.stringify(envelope)),
  });
  return { envelope, msgBase64 };
}

export async function verifyLiveSignalSignature(params: {
  state: ClientState;
  cipherSuite: CiphersuiteImpl;
  gid: string;
  envelope: LiveSignalEnvelope;
}): Promise<boolean> {
  const publicKey = memberSignatureKey(params.state, params.envelope.pubkey);
  if (!publicKey) return false;
  let signature: Uint8Array;
  try {
    signature = decodeBase64(params.envelope.mls_sig);
  } catch {
    return false;
  }
  const signedContent = encoder.encode(
    JSON.stringify([params.gid, params.envelope.id]),
  );
  return params.cipherSuite.signature.verify(
    publicKey,
    labeledSignatureContent(LIVE_SIGNAL_LABEL, signedContent),
    signature,
  );
}

export async function openLiveSignal(params: {
  state: ClientState;
  cipherSuite: CiphersuiteImpl;
  msgBase64: string;
  gid: string;
}): Promise<LiveSignal | null> {
  const plaintext = await openGroupPayload({
    state: params.state,
    cipherSuite: params.cipherSuite,
    payloadBase64: params.msgBase64,
  });
  const { envelope, signal } = parseLiveSignal(plaintext, params.gid);
  if (!signal) return null;
  const valid = await verifyLiveSignalSignature({
    state: params.state,
    cipherSuite: params.cipherSuite,
    gid: params.gid,
    envelope,
  });
  if (!valid) {
    throw new Error("Invalid live signal signature");
  }
  return signal;
}
