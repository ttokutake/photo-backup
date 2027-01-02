import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

test("自分の項目だけを選択して削除し、同じ原本を再登録できる", async ({
  page,
  request,
  baseURL,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const space = { "x-test-space": `trial-${randomUUID()}` };
  const headers = { ...space, Origin: String(baseURL), "X-Photo-Member": "a" };
  await page.setExtraHTTPHeaders(space);
  await page.goto("/");
  const upload = async () => {
    await expect(page.locator("#pick")).toBeEnabled();
    await page
      .locator("#files")
      .setInputFiles(["tests/fixtures/night.jpg", "tests/fixtures/dune.mp4"]);
    await page.locator("#begin").click();
    await expect(page.locator("#transfer")).toContainText("新規 2");
    await expect(page.locator("section button")).toHaveCount(2);
  };
  await upload();
  const tile = page.locator('section button[aria-label*="night.jpg"]');
  const id = await tile.getAttribute("data-id");
  const path = `/api/media/${id}`;
  const thumb = await tile.locator("img").getAttribute("src");
  if (!thumb) throw Error();
  const tag = (await request.get(thumb, { headers })).headers().etag;
  expect(tag).toBeTruthy();
  await tile.tap();
  await page.locator("#share").click();
  await expect(page.locator("#share")).toHaveText("共有を解除");
  const partner = { ...headers, "x-scenario": "b", "X-Photo-Member": "b" };
  expect((await request.delete(path, { headers: partner })).status()).toBe(404);
  const denied: Record<string, string>[] = [
    { "x-scenario": "anonymous" },
    { "x-scenario": "expired" },
    { Origin: "null" },
    { "X-Photo-Member": "b" },
    { "X-Photo-Catalog-Id": "f".repeat(64) },
    { "X-Photo-Generation": randomUUID() },
  ];
  for (const extra of denied) {
    expect([401, 403]).toContain(
      (
        await request.delete(path, { headers: { ...headers, ...extra } })
      ).status(),
    );
  }
  expect(
    (await request.get(`${path}/original`, { headers: partner })).status(),
  ).toBe(200);
  await page.getByRole("button", { name: "詳細" }).click();
  await page.locator("#preview footer .remove").click();
  await expect(page.getByRole("alertdialog")).toContainText("1件");
  await expect(
    page.getByRole("alertdialog").getByText("キャンセル"),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toBeHidden();
  await expect(page.locator("#preview")).toBeVisible();
  await page.keyboard.press("Escape");
  await tile.press("Shift+Enter");
  await page.locator('section button[aria-label*="dune.mp4"]').tap();
  await page.locator("#selection .remove").click();
  await expect(page.getByRole("alertdialog")).toContainText("2件");
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "削除する" })
    .click();
  await expect(page.locator(".toast")).toHaveText("2件を削除しました。");
  await expect(tile).toHaveCount(0);
  for (const viewer of [headers, partner]) {
    for (const url of [thumb, `${path}/original`, `${path}/download`]) {
      const res = await request.get(url, {
        headers: { ...viewer, "If-None-Match": tag },
      });
      expect(res.status()).toBe(404);
      expect(res.headers()["x-mock-reads"]).toBe("0");
    }
  }
  await upload();
  expect(
    await page
      .locator("section button")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-id"))),
  ).not.toContain(id);
  expect(
    await (await request.get("/api/media", { headers: partner })).json(),
  ).toEqual([]);
});

test("権限不足では目録を残し、応答喪失後は未削除版だけ再試行する", async ({
  page,
  request,
  baseURL,
}) => {
  const space = { "x-test-space": `trial-${randomUUID()}` };
  const headers = { ...space, Origin: String(baseURL), "X-Photo-Member": "a" };
  await page.setExtraHTTPHeaders(space);
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  await page.locator("#files").setInputFiles("tests/fixtures/night.jpg");
  const start = page.waitForRequest("**/api/uploads");
  await page.locator("#begin").click();
  const data = (await start).postDataJSON();
  const tile = page.locator("section button").first();
  await expect(tile).toBeVisible();
  const id = await tile.getAttribute("data-id");
  const path = `/api/media/${id}`;
  const fault = (file: string, mode: string) =>
    writeFileSync(`.seed/${file}.fault`, mode);
  const remove = async () => {
    await tile.tap();
    await page.locator("#preview footer .remove").click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "削除する" })
      .click();
  };
  fault(String(id), "forbid-versions");
  await remove();
  await expect(page.getByText(/保存先の権限/)).toBeVisible();
  await expect(page.locator(".toast")).toBeEmpty();
  fault(String(id), "hold-versions");
  fault(`${id}-thumb.jpg`, "forbid-DELETE");
  const active = request.delete(path, { headers });
  try {
    await expect
      .poll(
        () =>
          readFileSync(`.seed/${id}.trace`, "utf8").trim().split("\n").length,
      )
      .toBe(2);
    expect((await request.delete(path, { headers })).status()).toBe(409);
    expect(
      (await request.post("/api/uploads", { headers, data })).status(),
    ).toBe(409);
    expect((await request.post("/api/trial-reset", { headers })).status()).toBe(
      409,
    );
  } finally {
    fault(String(id), "");
  }
  expect((await active).status()).toBe(424);
  expect((await request.get(`${path}/original`, { headers })).status()).toBe(
    200,
  );
  expect((await request.put(`${path}/share`, { headers })).status()).toBe(204);
  fault(`${id}-thumb.jpg`, "lost-DELETE");
  await remove();
  await expect(page.getByText("削除を再試行", { exact: true })).toBeVisible();
  const partner = { ...headers, "x-scenario": "b", "X-Photo-Member": "b" };
  expect(
    await (await request.get("/api/media", { headers: partner })).json(),
  ).toEqual([]);
  expect((await request.get(`${path}/original`, { headers })).status()).toBe(
    404,
  );
  expect((await request.put(`${path}/share`, { headers })).status()).toBe(404);
  const generation = (await request.get("/api/media", { headers })).headers()[
    "x-photo-generation"
  ];
  expect(
    (
      await request.put("/api/shares", {
        headers: { ...headers, "X-Photo-Generation": generation },
        data: [id],
      })
    ).status(),
  ).toBe(404);
  expect((await request.post("/api/uploads", { headers, data })).status()).toBe(
    409,
  );
  await tile.tap();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "削除する" })
    .click();
  await expect(tile).toHaveCount(0);
  await expect(page.locator(".toast")).toHaveText("1件を削除しました。");
  expect(
    readFileSync(`.seed/${id}-thumb.jpg.trace`, "utf8").match(/DELETE/g),
  ).toHaveLength(2);
  expect(
    readFileSync(`.seed/${id}.jpg.trace`, "utf8").match(/DELETE/g),
  ).toHaveLength(1);
});

test("削除の途中で拒否されたら成功通知を出さず、確認済み件数と理由を残す", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  const calls: string[] = [];
  await page.route("**/api/media/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    calls.push(route.request().url());
    await route.fulfill({ status: calls.length === 1 ? 204 : 424 });
  });
  await page.locator("[data-id=dawn]").press("Shift+Enter");
  await page.locator("[data-id=dune]").tap();
  await page.locator("#selection .remove").click();
  await page
    .getByRole("alertdialog")
    .getByText("削除する", { exact: true })
    .click();
  await expect(
    page.getByText(/1 \/ 2件の削除を確認しました。保存先の権限/),
  ).toBeVisible();
  await expect(page.locator(".toast")).toBeEmpty();
  expect(calls).toHaveLength(2);
});
