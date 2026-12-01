import { describe, expect, test } from "vitest";
import type { GroupMessage } from "@cordn/core";
import { decodeGroupMessageStream } from "./coordinatorClient.ts";

const first: GroupMessage = {
  cursor: 1,
  gid: "group-a",
  msg_64: "bWlzbA==",
  at: 100,
};
const second: GroupMessage = { ...first, cursor: 2, at: 101 };

async function decode(chunks: string[]): Promise<GroupMessage[]> {
  async function* input(): AsyncGenerator<{ value: string }> {
    for (const value of chunks) yield { value };
  }

  const messages: GroupMessage[] = [];
  for await (const message of decodeGroupMessageStream(input())) {
    messages.push(message);
  }
  return messages;
}

describe("decodeGroupMessageStream", () => {
  test("accepts legacy complete-record chunks without delimiters", async () => {
    await expect(
      decode([JSON.stringify(first), JSON.stringify(second)]),
    ).resolves.toEqual([first, second]);
  });

  test("reassembles fragmented and coalesced newline-delimited records", async () => {
    const firstWire = `${JSON.stringify(first)}\n`;
    const secondWire = `${JSON.stringify(second)}\n`;

    await expect(
      decode([
        firstWire.slice(0, 17),
        firstWire.slice(17) + secondWire.slice(0, 23),
        secondWire.slice(23),
      ]),
    ).resolves.toEqual([first, second]);
  });
});
