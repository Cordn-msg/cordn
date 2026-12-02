import { describe, expect, test } from "vitest";
import {
  MAX_COORDINATOR_ACKS_PER_REQUEST,
  MAX_COORDINATOR_PAGE_LIMIT,
} from "@cordn/core";

import {
  COORDINATOR_ACK_BATCH_SIZE,
  DEFAULT_COORDINATOR_PAGE_LIMIT,
} from "./coordinatorClient.ts";

describe("client request sizing", () => {
  // The client keeps local copies to stay installable against an unpublished
  // core; these assertions keep them from drifting above the server caps,
  // which would turn every read into a hard rejection.
  test("stays within the contract caps", () => {
    expect(DEFAULT_COORDINATOR_PAGE_LIMIT).toBeLessThanOrEqual(
      MAX_COORDINATOR_PAGE_LIMIT,
    );
    expect(COORDINATOR_ACK_BATCH_SIZE).toBeLessThanOrEqual(
      MAX_COORDINATOR_ACKS_PER_REQUEST,
    );
  });
});
