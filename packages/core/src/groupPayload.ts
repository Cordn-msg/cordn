import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { concatBytes, randomBytes } from "@noble/ciphers/utils.js";
import { mlsExporter, type ClientState, type CiphersuiteImpl } from "ts-mls";

import { decodeBase64, encodeBase64 } from "./base64.ts";

const encoder = new TextEncoder();

/** Sealed group payload (spec/03.md §4): 12-byte nonce || ciphertext+tag. */
export async function sealGroupPayload(params: {
  state: ClientState;
  cipherSuite: CiphersuiteImpl;
  plaintext: Uint8Array;
}): Promise<string> {
  const key = await mlsExporter(
    params.state.keySchedule.exporterSecret,
    "cordn",
    encoder.encode("group-payload"),
    32,
    params.cipherSuite,
  );
  const nonce = randomBytes(12);
  const ciphertext = chacha20poly1305(key, nonce, new Uint8Array(0)).encrypt(
    params.plaintext,
  );
  return encodeBase64(concatBytes(nonce, ciphertext));
}

export async function openGroupPayload(params: {
  state: ClientState;
  cipherSuite: CiphersuiteImpl;
  payloadBase64: string;
}): Promise<Uint8Array> {
  const key = await mlsExporter(
    params.state.keySchedule.exporterSecret,
    "cordn",
    encoder.encode("group-payload"),
    32,
    params.cipherSuite,
  );
  const payload = decodeBase64(params.payloadBase64);
  if (payload.length < 28) {
    throw new Error("Invalid sealed payload: too short");
  }
  const nonce = payload.subarray(0, 12);
  const ciphertext = payload.subarray(12);
  return chacha20poly1305(key, nonce, new Uint8Array(0)).decrypt(ciphertext);
}
