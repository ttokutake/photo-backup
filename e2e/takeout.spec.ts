import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { block, maxFile, maxThumb } from "../shared/backup";

test("分割フォルダから保存済みの動画の撮影日だけを補完する", async ({
  page,
  request,
}, info) => {
  const headers = { "x-test-space": `trial-${randomUUID()}` };
  await page.setExtraHTTPHeaders(headers);
  await page.goto("/");
  const folder = info.outputPath("本人");
  const part = (n: string) =>
    join(
      folder,
      `takeout-20260401T120000Z-1-${n}`,
      "Takeout",
      "Google フォト",
      "動画",
    );
  for (const n of ["001", "002"]) mkdirSync(part(n), { recursive: true });
  const name = "clip.mp4";
  copyFileSync("tests/fixtures/dune.mp4", join(part("001"), name));
  const upload = async () => {
    await page.locator("#pick").click();
    const picker = page.waitForEvent("filechooser");
    await page.locator("#folder").click();
    await (await picker).setFiles(folder);
    await expect(page.locator("#total")).toContainText("1件");
    await page.locator("#begin").click();
    await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
      timeout: 15000,
    });
    await page.locator("#transferAction").click();
  };
  await upload();
  await expect(page.locator("section h2")).toHaveText("撮影日不明");
  const list = async (period = "") =>
    (await request.get(`/api/media?period=${period}`, { headers })).json();
  const [original] = await list();
  const period = page.locator("#period");
  await period.click();
  await page.locator("#calendar button").last().click();
  await expect(period).toHaveAccessibleName("絞り込み：撮影日不明");
  const tile = page.locator(`[data-id="${original.id}"]`);
  await expect(tile).toBeVisible();
  if (original.preview)
    await expect(tile.locator("img")).toHaveJSProperty("complete", true);
  const paths: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith("/api/")) paths.push(path);
  });
  const meta = join(part("002"), `${name}.supplemental-metadata.json`);
  writeFileSync(
    meta,
    JSON.stringify({
      title: name,
      photoTakenTime: { timestamp: "1704067200" },
      geoData: { latitude: 12.34 },
    }),
  );
  const post = page.waitForResponse((r) => r.url().endsWith("/api/uploads"));
  const refreshed = page.waitForResponse((r) =>
    r.url().includes("/api/media?period=unknown"),
  );
  await upload();
  expect((await post).headers()["x-mock-reads"]).toBe("0");
  expect((await refreshed).headers()["x-mock-reads"]).toBe("0");
  expect(Object.keys((await post).request().postDataJSON()).sort()).toEqual([
    "bytes",
    "captured",
    "hashes",
    "title",
    "type",
  ]);
  await expect(tile).toHaveCount(0);
  await expect(period).toHaveAccessibleName("絞り込み：撮影日不明");
  expect(paths).toEqual(["/api/uploads", "/api/media"]);
  expect(await list("unknown")).toEqual([]);
  expect(await list("2024-01")).toEqual([
    { ...original, captured: "2024-01-01T00:00:00Z" },
  ]);
  await period.click();
  await page.locator("#calendar input").fill("2024");
  await page.getByRole("button", { name: "1月", exact: true }).click();
  await expect(tile).toBeVisible();
  await expect(page.locator("section h2")).toHaveText("2024年1月1日");
  if (original.preview)
    await expect(tile.locator("img")).toHaveJSProperty("complete", true);
  paths.length = 0;
  writeFileSync(
    meta,
    JSON.stringify({
      title: name,
      photoTakenTime: { timestamp: "1609459200" },
    }),
  );
  await upload();
  expect(paths).toEqual(["/api/uploads"]);
  expect(await list("2021")).toEqual([]);
  expect(readFileSync(`.seed/${original.id}.mp4.trace`, "utf8")).toBe("PUT\n");
});

test("共有相手・同名の別原本・旧世代では補完せず、競合した日時は先着だけを採用", async ({
  request,
  baseURL,
}) => {
  const headers = {
    "x-test-space": `trial-${randomUUID()}`,
    "X-Photo-Member": "a",
    Origin: String(baseURL),
  };
  const other = { ...headers, "x-scenario": "b", "X-Photo-Member": "b" };
  const bytes = readFileSync("tests/fixtures/night.jpg");
  const data = {
    title: "a.jpg",
    type: "image/jpeg",
    bytes: bytes.length,
    hashes: [createHash("sha256").update(bytes).digest("hex")],
  };
  const post = (
    captured?: string,
    as: Record<string, string> = headers,
    hashes = data.hashes,
  ) =>
    request.post("/api/uploads", {
      headers: as,
      data: { ...data, captured, hashes },
    });
  const { id } = await (await post()).json();
  const media = `/api/media/${id}`;
  expect((await (await post("2010-01-01")).json()).complete).toBe(false);
  for (const [suffix, body] of [
    ["0", bytes],
    ["finish", bytes],
  ] as const) {
    expect(
      (
        await request.put(`/api/uploads/${id}/${suffix}`, {
          headers,
          data: body,
        })
      ).status(),
    ).toBe(200);
  }
  expect((await request.put(`${media}/share`, { headers })).status()).toBe(204);
  const shared = async () =>
    (await (await request.get("/api/media", { headers: other })).json())[0];
  const entry = await shared();
  expect(entry).toMatchObject({ id, shared: true, mine: false });
  expect(entry.captured).toBeUndefined();
  const etag = (
    await request.get(`${media}/thumb`, { headers: other })
  ).headers().etag;
  expect(etag).toBeTruthy();
  expect((await post("2024-02-30")).status()).toBe(400);
  expect(
    (
      await post("2024-02-29", { ...headers, "X-Photo-Generation": "stale" })
    ).status(),
  ).toBe(403);
  expect((await (await post("2024-01-02", other)).json()).id).not.toBe(id);
  expect(
    (await (await post("2024-01-02", headers, ["0".repeat(64)])).json()).id,
  ).not.toBe(id);
  expect(await shared()).toEqual(entry);
  // 原本と縮小画像、上の未完了予約2件を除き、本文を送らず予約だけで残りの容量を埋める。
  let available = 100_000_000_000 - 4 * bytes.length - 9 * maxThumb;
  for (let i = 1; i <= 7; i++) {
    const length = Math.min(available, maxFile);
    const fill = await request.post("/api/uploads", {
      headers,
      data: {
        ...data,
        bytes: length,
        hashes: Array(Math.ceil(length / block)).fill(String(i).repeat(64)),
      },
    });
    expect(fill.status()).toBe(200);
    available -= length;
  }
  expect(available).toBe(0);
  const dates = ["2024-02-29", "2025-01-02"];
  const receipts = await Promise.all(
    dates.map(async (date) => (await post(date)).json()),
  );
  expect(receipts.filter((r) => r.captureAdded)).toHaveLength(1);
  expect((await post(undefined, headers, ["f".repeat(64)])).status()).toBe(507);
  expect(await shared()).toEqual({
    ...entry,
    captured: dates[receipts.findIndex((r) => r.captureAdded)],
  });
  expect(
    (
      await request.get(`${media}/thumb`, {
        headers: { ...other, "If-None-Match": etag },
      })
    ).status(),
  ).toBe(304);
});
