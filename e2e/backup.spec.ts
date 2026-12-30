import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { block } from "../shared/backup";

const jpeg = readFileSync("tests/fixtures/night.jpg");
const video = readFileSync("tests/fixtures/dune.mp4");
const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

test("picker defaults, exclusion, private restore, grants and automatic duplicate skip", async ({
  page,
  request,
  baseURL,
}) => {
  const space = { "x-test-space": randomUUID() };
  await page.setExtraHTTPHeaders(space);
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.method() !== "GET") writes.push(new URL(req.url()).pathname);
  });
  await page.goto("/");
  const open = page.waitForEvent("filechooser");
  await page.locator("#pick").click();
  await (await open).setFiles([
    "tests/fixtures/night.jpg",
    "tests/fixtures/dune.mp4",
  ]);
  await expect(page.locator("#candidates :checked")).toHaveCount(2);
  await page.getByLabel(/dune.mp4/).uncheck();
  await expect(page.locator("#total")).toContainText("1件");
  expect(writes).toEqual([]);
  await page.getByText("バックアップ開始").click();
  await expect(page.locator("#total")).toHaveText("完了・保存済み 1件");
  expect(writes).toHaveLength(3);
  const id = writes[1].split("/")[3];
  const path = `/api/media/${id}`;
  const partner = { ...space, "x-scenario": "b" };
  const other = async () =>
    request.get(`${path}/download`, { headers: partner });
  expect((await other()).status()).toBe(404);
  await page.getByText("一覧へ").click();
  await page.getByText("night.jpg", { exact: true }).click();
  await expect(page.locator("dialog img")).toHaveJSProperty(
    "naturalWidth",
    960,
  );
  await page.getByText("相手に共有").click();
  await expect(page.locator("dialog")).not.toBeVisible();
  expect((await (await other()).body()).equals(jpeg)).toBe(true);
  expect(
    (
      await request.delete(`${path}/share`, {
        headers: { ...partner, "X-Photo-Member": "b", Origin: String(baseURL) },
      })
    ).status(),
  ).toBe(404);
  await page.getByText("night.jpg", { exact: true }).click();
  await page.getByText("共有を解除").click();
  await expect(page.locator("dialog")).not.toBeVisible();
  expect((await other()).status()).toBe(404);
  await page.locator("#files").setInputFiles({
    name: "renamed.jpg",
    mimeType: "image/jpeg",
    buffer: jpeg,
  });
  const before = writes.length;
  await page.locator("#begin").click();
  await expect(page.locator("#candidates span")).toHaveText("保存済み");
  expect(writes.slice(before)).toEqual(["/api/uploads"]);
  await page.reload();
  await expect(
    page.locator("section button").filter({ hasText: "night.jpg" }),
  ).toHaveCount(1);
});
test("a paused video resumes at the first missing part after reselection", async ({
  page,
  request,
}) => {
  const headers = { "x-test-space": randomUUID() };
  await page.setExtraHTTPHeaders(headers);
  const data = Buffer.concat([video, Buffer.alloc(block)]);
  const file = { name: "test.mp4", mimeType: "video/mp4", buffer: data };
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  const parts: number[] = [];
  let notify = () => {};
  const stalled = new Promise<void>((resolve) => {
    notify = resolve;
  });
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/uploads/*/*", async (route) => {
    const part = route.request().url().split("/").pop();
    if (part !== "finish") parts.push(Number(part));
    if (parts.length === 2 && part === "1") {
      notify();
      await wait;
      await route.abort().catch(() => {});
      return;
    }
    await route.continue();
  });
  await page.locator("#files").setInputFiles(file);
  await page.locator("#begin").click();
  await stalled;
  await page.getByText("一時停止").click();
  release();
  await expect(page.locator("#begin")).toHaveText("再開");
  await page.reload();
  await expect(page.locator("#pick")).toBeEnabled();
  await page.locator("#files").setInputFiles(file);
  const finish = page.waitForResponse((r) => r.url().endsWith("/finish"));
  await page.locator("#begin").click();
  await expect(page.locator("#total")).toHaveText("完了・保存済み 1件", {
    timeout: 12000,
  });
  const { id } = await (await finish).json();
  expect(parts).toEqual([0, 1, 1]);
  const saved = await request.get(`/api/media/${id}/download`, { headers });
  expect((await saved.body()).equals(data)).toBe(true);
  const range = await request.get(`/api/media/${id}/original`, {
    headers: { ...headers, Range: `bytes=${block - 2}-${block + 2}` },
  });
  expect(range.status()).toBe(206);
  expect((await range.body()).equals(data.subarray(block - 2, block + 3))).toBe(
    true,
  );
});
test("reservation is owner-scoped, ordered, hash verified and idempotent", async ({
  request,
  baseURL,
}) => {
  const headers = {
    "x-test-space": randomUUID(),
    "X-Photo-Member": "a",
    Origin: String(baseURL),
  };
  const data = {
    title: "sample.jpg",
    bytes: jpeg.length,
    type: "image/jpeg",
    hashes: [digest(jpeg)],
  };
  const post = () =>
    request.post("/api/uploads", { headers, data }).then((r) => r.json());
  expect(
    (
      await request.post("/api/uploads", {
        headers: { ...headers, Origin: "null" },
        data,
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await request.post("/api/uploads", {
        headers: { ...headers, "x-scenario": "b" },
        data,
      })
    ).status(),
  ).toBe(403);
  const [one, two] = await Promise.all([post(), post()]);
  expect(one).toEqual(two);
  expect(one.complete).toBe(false);
  const object = `/api/media/${one.id}/original`;
  const path = `/api/uploads/${one.id}/`;
  const put = (suffix: string, bytes: Buffer) =>
    request
      .put(path + suffix, { headers, data: bytes })
      .then((r) => r.status());
  expect((await request.get(object, { headers })).status()).toBe(404);
  expect(await put("1", jpeg)).toBe(409);
  expect(await put("finish", jpeg)).toBe(409);
  const corrupt = Buffer.from(jpeg);
  corrupt[corrupt.length - 1] ^= 1;
  expect(await put("0", corrupt)).toBe(422);
  expect(
    (
      await request.put(`${path}0`, {
        headers: { ...headers, "x-scenario": "b", "X-Photo-Member": "b" },
        data: jpeg,
      })
    ).status(),
  ).toBe(404);
  expect(await put("0", jpeg)).toBe(200);
  expect((await post()).next).toBe(1);
  expect(await put("0", jpeg)).toBe(409);
  expect(await put("finish", Buffer.alloc(0))).toBe(200);
  expect((await post()).complete).toBe(true);
  expect(
    (await (await request.get(object, { headers })).body()).equals(jpeg),
  ).toBe(true);
  data.hashes = [digest(Buffer.alloc(jpeg.length))];
  expect((await post()).id).not.toBe(one.id);
});
test("restoring old grants requires a fresh owner decision", async ({
  request,
  baseURL,
}) => {
  const headers = { "x-test-space": randomUUID() };
  const path = "/api/media/forest";
  expect((await request.get(`${path}/thumb`, { headers })).status()).toBe(200);
  for (const epoch of ["", "after-restore"]) {
    const restored = { ...headers, "x-test-epoch": epoch };
    for (const action of ["thumb", "original", "download"])
      expect(
        (
          await request.get(`${path}/${action}`, { headers: restored })
        ).status(),
      ).toBe(404);
    const list = await (
      await request.get("/api/media", { headers: restored })
    ).json();
    expect(list.map((entry: { id: string }) => entry.id)).not.toContain(
      "forest",
    );
    const owner = {
      ...restored,
      "x-scenario": "b",
      "X-Photo-Member": "b",
      Origin: String(baseURL),
    };
    expect(
      (await request.get(`${path}/original`, { headers: owner })).status(),
    ).toBe(200);
    expect(
      (await request.put(`${path}/share`, { headers: owner })).status(),
    ).toBe(epoch ? 204 : 409);
    if (epoch)
      expect(
        (await request.get(`${path}/original`, { headers: restored })).status(),
      ).toBe(200);
  }
});

test("pagination and same-name originals preserve every authorized entry", async ({
  request,
  baseURL,
}) => {
  const headers = {
    "x-test-space": randomUUID(),
    "X-Photo-Member": "a",
    Origin: String(baseURL),
  };
  const sample = readFileSync("tests/fixtures/dawn-thumb.jpg");
  for (let i = 0; i < 46; i++) {
    const bytes = Buffer.concat([sample, Buffer.from([i])]);
    const { id } = await (
      await request.post("/api/uploads", {
        headers,
        data: {
          title: "same.jpg",
          type: "image/jpeg",
          bytes: bytes.length,
          hashes: [digest(bytes)],
        },
      })
    ).json();
    const path = `/api/uploads/${id}/`;
    expect(
      (await request.put(`${path}0`, { headers, data: bytes })).status(),
    ).toBe(200);
    expect(
      (
        await request.put(`${path}finish`, { headers, data: Buffer.alloc(0) })
      ).status(),
    ).toBe(200);
  }
  const first = await request.get("/api/media", { headers });
  const cursor = first.headers()["x-next"];
  expect(cursor).toBeTruthy();
  const second = await request.get("/api/media", {
    headers,
    params: { before: cursor },
  });
  const all = [...(await first.json()), ...(await second.json())];
  expect(all).toHaveLength(49);
  expect(new Set(all.map((i) => i.id)).size).toBe(49);
  expect(all.filter((i) => i.title === "same.jpg")).toHaveLength(46);
  expect(second.headers()["x-next"]).toBeUndefined();
  const other = await request.get("/api/media", {
    headers: { ...headers, "x-scenario": "b" },
  });
  expect(await other.json()).toHaveLength(3);
});
