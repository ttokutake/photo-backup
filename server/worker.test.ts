import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

vi.mock("../.worker/assets", () => ({ assets: new Map() }));
vi.mock("./household", () => ({ Household: class {} }));

import worker from "./worker";

it("rejects incomplete production configuration before assets or reservations", async () => {
  const email = (part: string) => [part, "example.invalid"].join("@");
  const id = email("a"),
    partner = email("b"),
    aud = "a".repeat(64);
  const fetch = vi.fn(() => new Response("ok"));
  const objectId = "d".repeat(64);
  const getByName = vi.fn((_name: string) => ({
    fetch,
    id: { toString: () => objectId },
  }));
  const env = {
    AUD: `sha256:${createHash("sha256").update(aud).digest("hex")}`,
    ACCESS_ALLOWED_EMAILS_JSON: JSON.stringify([id, partner]),
    SHARE_EPOCH: crypto.randomUUID(),
    B2_BUCKET: "example",
    B2_REGION: "us-west-000",
    B2_APPLICATION_KEY: crypto.randomUUID(),
    B2_KEY_ID: crypto.randomUUID(),
  };
  const account = crypto.randomUUID();
  const request = (
    patch: object,
    viewer = id,
    audience = aud,
    write = false,
    subject = account,
  ) =>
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
        HOUSEHOLD: { getByName },
        ...patch,
      } as unknown as Parameters<typeof worker.fetch>[1],
      {
        access: {
          aud: audience,
          getIdentity: async () => ({ email: viewer, user_uuid: subject }),
        },
      } as unknown as ExecutionContext,
    );
  for (const key of Object.keys(env)) {
    expect((await request({ [key]: undefined })).ok).toBe(false);
    expect((await request({ [key]: undefined }, id, aud, true)).ok).toBe(false);
  }
  expect((await request({ OBJECTS: { fetch } })).status).toBe(503);
  for (const ACCESS_ALLOWED_EMAILS_JSON of [
    "ab",
    JSON.stringify([id, id]),
    JSON.stringify([id, id.toUpperCase()]),
    JSON.stringify([id, ` ${partner}`]),
    JSON.stringify([id, partner, email("third")]),
    JSON.stringify([account, crypto.randomUUID()]),
    JSON.stringify([id, ""]),
    [id, partner],
  ])
    expect((await request({ ACCESS_ALLOWED_EMAILS_JSON })).status).toBe(403);
  expect((await request({}, email("third"))).status).toBe(403);
  expect((await request({}, id, "b".repeat(64))).status).toBe(401);
  expect((await request({ SEED: "[]" })).status).toBe(503);
  expect((await request({}, partner, aud, true)).status).toBe(403);
  expect((await request({}, id, aud, false, "")).status).toBe(401);
  expect(
    (await request({}, id, aud, false, "00000000-0000-0000-0000-000000000000"))
      .status,
  ).toBe(401);
  expect(getByName).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  const response = await request({}, partner);
  expect(response.headers.get("X-Photo-Member")).toBe("b");
  expect(response.headers.get("X-Photo-Storage")).toBe("b2");
  expect(response.headers.get("X-Photo-Catalog-Id")).toBe(objectId);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(getByName).toHaveBeenCalledTimes(1);
  const catalog = getByName.mock.calls[0]?.at(0);
  expect(catalog).toMatch(/^[0-9a-f]{64}$/);
  const reversed = {
    ACCESS_ALLOWED_EMAILS_JSON: JSON.stringify([partner.toUpperCase(), id]),
  };
  for (const pair of [{}, reversed]) {
    expect(
      (await request(pair, id.toUpperCase())).headers.get("X-Photo-Member"),
    ).toBe("a");
    expect((await request(pair, partner)).headers.get("X-Photo-Member")).toBe(
      "b",
    );
  }
  for (const call of getByName.mock.calls) expect(call).toEqual([catalog]);
  expect(
    (
      await request({
        ACCESS_ALLOWED_EMAILS_JSON: JSON.stringify([id, email("other")]),
      })
    ).status,
  ).toBe(200);
  expect(getByName.mock.calls.at(-1)).not.toEqual([catalog]);
  expect(JSON.stringify(getByName.mock.calls)).not.toContain("@");
});
