import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

vi.mock("./household", () => ({ Household: class {} }));

import worker from "./worker";

it("rejects incomplete production configuration before assets or reservations", async () => {
  const id = crypto.randomUUID(),
    partner = crypto.randomUUID(),
    aud = "a".repeat(64);
  const fetch = vi.fn(() => new Response("ok"));
  const getByName = vi.fn(() => ({ fetch }));
  const env = {
    AUD: `sha256:${createHash("sha256").update(aud).digest("hex")}`,
    MEMBERS: JSON.stringify([id, partner]),
    SHARE_EPOCH: crypto.randomUUID(),
    B2_BUCKET: "example",
    B2_REGION: "us-west-000",
    B2_APPLICATION_KEY: crypto.randomUUID(),
    B2_KEY_ID: crypto.randomUUID(),
  };
  const request = (patch: object, viewer = id, audience = aud, write = false) =>
    worker.fetch(
      write
        ? new Request("https://example.invalid/api/uploads", {
            method: "POST",
            headers: {
              Origin: "https://example.invalid",
              "X-Photo-Member": "a",
            },
          })
        : new Request("https://example.invalid/api/media"),
      {
        ...env,
        ASSETS: { fetch },
        HOUSEHOLD: { getByName },
        ...patch,
      } as unknown as Parameters<typeof worker.fetch>[1],
      {
        access: {
          aud: audience,
          getIdentity: async () => ({ user_uuid: viewer }),
        },
      } as unknown as ExecutionContext,
    );
  for (const key of Object.keys(env)) {
    expect((await request({ [key]: undefined })).ok).toBe(false);
    expect((await request({ [key]: undefined }, id, aud, true)).ok).toBe(false);
  }
  expect((await request({ OBJECTS: { fetch } })).status).toBe(503);
  for (const MEMBERS of [
    "ab",
    JSON.stringify([id, id]),
    JSON.stringify([id, ""]),
    [id, partner],
  ])
    expect((await request({ MEMBERS })).status).toBe(403);
  expect((await request({}, crypto.randomUUID())).status).toBe(403);
  expect((await request({}, id, "b".repeat(64))).status).toBe(401);
  expect((await request({ SEED: "[]" })).status).toBe(503);
  expect(getByName).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  const response = await request({}, partner);
  expect(response.headers.get("X-Photo-Member")).toBe("b");
  expect(response.headers.get("X-Photo-Storage")).toBe("b2");
  expect(getByName).toHaveBeenCalledWith(env.MEMBERS);
});
