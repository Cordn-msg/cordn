import { describe, expect, test } from "vitest";

import {
  decodeCordnGroupMetadata,
  encodeCordnGroupMetadata,
  normalizePubkey,
  safeNormalizePubkey,
} from "./groupMetadata.ts";

const utf8 = (value: string): number[] =>
  Array.from(new TextEncoder().encode(value));
const u16 = (value: number): number[] => [(value >> 8) & 0xff, value & 0xff];
const field = (data: number[]): number[] => [...u16(data.length), ...data];

describe("cordn group metadata codec", () => {
  test("roundtrips v1 metadata", () => {
    const metadata = {
      name: "demo",
      description: "shared group",
      adminPubkeys: ["11".repeat(32), "22".repeat(32)],
      icon: "🧵",
      imageUrl: "https://example.com/group.png",
    };

    const encoded = encodeCordnGroupMetadata(metadata);
    const decoded = decodeCordnGroupMetadata(encoded);

    expect(decoded).toEqual(metadata);
  });

  test("encodes the legacy v1 five-field layout", () => {
    const admin = "11".repeat(32);
    const encoded = encodeCordnGroupMetadata({
      name: "demo",
      description: "shared group",
      adminPubkeys: [admin],
      icon: "D",
      imageUrl: "https://example.com/group.png",
    });

    expect(Array.from(encoded)).toEqual([
      ...u16(1),
      ...field(utf8("demo")),
      ...field(utf8("shared group")),
      ...field(Array.from({ length: 32 }, () => 0x11)),
      ...field(utf8("D")),
      ...field(utf8("https://example.com/group.png")),
    ]);
  });

  test("treats empty optional fields as absent", () => {
    const encoded = encodeCordnGroupMetadata({ name: "egalitarian" });

    expect(decodeCordnGroupMetadata(encoded)).toEqual({
      name: "egalitarian",
      description: undefined,
      adminPubkeys: undefined,
      icon: undefined,
      imageUrl: undefined,
    });
  });

  test("ignores unknown trailing fields from future versions", () => {
    const encoded = encodeCordnGroupMetadata({ name: "egalitarian" });
    const withFutureField = new Uint8Array([
      ...encoded,
      0,
      3,
      9,
      9,
      9, // a field a future version appended
    ]);

    expect(decodeCordnGroupMetadata(withFutureField)).toEqual({
      name: "egalitarian",
    });
  });

  test("decodes groups written with the accidental empty routing field", () => {
    const encoded = encodeCordnGroupMetadata({ name: "legacy" });
    const withEmptyRouting = new Uint8Array([...encoded, 0, 0]);

    expect(decodeCordnGroupMetadata(withEmptyRouting)).toEqual({
      name: "legacy",
    });
  });
});

describe("normalization (single definition across clients)", () => {
  test("normalizePubkey trims before validating and lowercases", () => {
    expect(normalizePubkey(`  ${"AB".repeat(32)} `)).toBe("ab".repeat(32));
    expect(() => normalizePubkey("1234")).toThrow(/Invalid pubkey/);
  });

  test("safeNormalizePubkey returns empty instead of throwing", () => {
    expect(safeNormalizePubkey("1234")).toBe("");
  });

  test("admin duplicates are rejected after normalization", () => {
    expect(() =>
      encodeCordnGroupMetadata({
        name: "demo",
        adminPubkeys: ["AB".repeat(32), "ab".repeat(32)],
      }),
    ).toThrow(/duplicates/);
  });

  test("a blank admin entry is rejected, never silently egalitarian", () => {
    expect(() =>
      encodeCordnGroupMetadata({ name: "demo", adminPubkeys: [""] }),
    ).toThrow(/Invalid pubkey/);
  });

  test("decode dedupes hostile repeated admin entries (ingestion never aborts)", () => {
    const admin = Array(32).fill(0x11);
    const blob = Uint8Array.from([
      ...u16(1),
      ...field(utf8("demo")),
      ...field([]),
      ...field([...admin, ...admin]), // the same admin twice
      ...field([]),
      ...field([]),
    ]);

    expect(decodeCordnGroupMetadata(blob).adminPubkeys).toEqual([
      "11".repeat(32),
    ]);
  });
});
