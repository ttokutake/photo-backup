import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { type StorageEnv, s3 } from "./s3";

it("refuses object deletion, invalid storage destinations and unsafe names before sending", async () => {
  let calls = 0;
  const env: StorageEnv = {
    B2_BUCKET: "local-fixtures",
    B2_REGION: "us-west-004",
    B2_KEY_ID: randomUUID(),
    B2_APPLICATION_KEY: randomUUID(),
    OBJECTS: {
      fetch: async () => {
        calls++;
        return new Response();
      },
    },
  };
  await expect(s3(env, "item.jpg", { method: "DELETE" })).rejects.toThrow();
  await expect(s3(env, "../item.jpg", { method: "GET" })).rejects.toThrow();
  await expect(
    s3({ ...env, B2_REGION: "invalid" }, "item.jpg", { method: "GET" }),
  ).rejects.toThrow();
  await expect(
    s3(env, "item.jpg", { method: "PUT", part: 0 }),
  ).rejects.toThrow();
  expect(calls).toBe(0);
});
