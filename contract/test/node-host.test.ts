import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createContractHost } from "../hosts/node/host.js";
// @ts-expect-error because: the suite is plain JavaScript so that it runs anywhere with Node alone
import { cases, runSuite } from "../suite/suite.mjs";

const host = createContractHost();
let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
});
afterAll(() => {
  host.closeAllConnections();
  return new Promise<void>((resolve) => host.close(() => resolve()));
});

describe("contract v1 against the TypeScript implementation", () => {
  for (const { name } of cases as { name: string }[]) {
    it(name, async () => {
      const [result] = await runSuite(baseUrl, { only: name });
      expect(result?.error).toBeUndefined();
      expect(result?.ok).toBe(true);
    });
  }
});
