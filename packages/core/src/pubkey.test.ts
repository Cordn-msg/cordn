import { bech32 } from "@scure/base";
import { describe, expect, test } from "vitest";

import { normalizePubkeyReference } from "./pubkey.ts";

const HEX = "1f".repeat(32);
const npubOf = (hex: string) =>
  bech32.encode("npub", bech32.toWords(Buffer.from(hex, "hex")), 5000);

describe("normalizePubkeyReference", () => {
  test("canonicalizes hex and npub to lowercase hex", () => {
    expect(normalizePubkeyReference(HEX)).toBe(HEX);
    expect(normalizePubkeyReference(HEX.toUpperCase())).toBe(HEX);
    expect(normalizePubkeyReference(`  ${HEX}  `)).toBe(HEX);
    expect(normalizePubkeyReference(npubOf(HEX))).toBe(HEX);
    expect(normalizePubkeyReference(npubOf(HEX).toUpperCase())).toBe(HEX);
  });

  test("does not echo the rejected value", () => {
    const nsec = bech32.encode("nsec", bech32.toWords(Buffer.alloc(32, 7)), 90);
    let message = "";
    try {
      normalizePubkeyReference(nsec);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      "Invalid pubkey reference: expected a 64-char hex pubkey or an npub",
    );
    expect(message).not.toContain(nsec);
  });

  test("rejects other bech32 types and malformed input", () => {
    expect(() => normalizePubkeyReference("")).toThrow("Invalid pubkey");
    expect(() => normalizePubkeyReference(HEX.slice(0, 63))).toThrow(
      "Invalid pubkey",
    );
    expect(() => normalizePubkeyReference("npub1short")).toThrow(
      "Invalid pubkey",
    );
    expect(() =>
      // A valid checksum for the wrong NIP-19 payload type.
      normalizePubkeyReference(
        bech32.encode(
          "nprofile",
          bech32.toWords(Buffer.from(HEX, "hex")),
          5000,
        ),
      ),
    ).toThrow("Invalid pubkey");
    expect(() =>
      normalizePubkeyReference(
        bech32.encode("nsec", bech32.toWords(Buffer.from(HEX, "hex")), 5000),
      ),
    ).toThrow("Invalid pubkey");
    expect(() =>
      // Corrupted checksum: flip the final character.
      normalizePubkeyReference(
        `${npubOf(HEX).slice(0, -1)}${npubOf(HEX).endsWith("q") ? "p" : "q"}`,
      ),
    ).toThrow("Invalid pubkey");
  });
});
