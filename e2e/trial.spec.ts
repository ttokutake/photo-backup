import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

const path = "/api/trial-reset";
test("settings reset requires confirmation, clears only the catalog and allows another trial", async ({
  page,
}) => {
  const space = { "x-test-space": `trial-${randomUUID()}` };
  await page.setExtraHTTPHeaders(space);
  let requests = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === path) requests++;
  });
  await page.goto("/");
  const open = page.locator("#openSettings");
  const reset = page.getByRole("button", { name: "試用データを初期化" });
  let previous = "";
  for (const i of [1, 2]) {
    const choose = page.waitForEvent("filechooser");
    await page.locator("#pick").click();
    await page.locator("#pickFiles").click();
    await (await choose).setFiles("tests/fixtures/night.jpg");
    await page.getByText("未保存分をバックアップ").click();
    await expect(page.locator("#total")).toHaveText("完了・保存済み 1件");
    await page.locator("#transferAction").click();
    await expect(page.locator("section img")).toHaveCount(1);
    const thumb = await page.locator("section img").getAttribute("src");
    if (!thumb) throw Error();
    expect(thumb).toMatch(/\/thumb\?v=[0-9a-f]{64}$/);
    expect(thumb).not.toBe(previous);
    previous = thumb;
    const image = await page.request.get(thumb, { headers: space });
    const digest = createHash("sha256")
      .update(await image.body())
      .digest("hex");
    const version = createHash("sha256")
      .update(`${thumb.split("/")[3]}:${digest}`)
      .digest("hex");
    expect(thumb.endsWith(`?v=${version}`)).toBe(true);
    const headers = { ...space, "If-None-Match": image.headers().etag };
    const cached = await page.request.get(thumb, { headers });
    expect(cached.status()).toBe(304);
    expect(cached.headers()["x-mock-reads"]).toBe("0");
    await open.click();
    await page.locator("#admin summary").click();
    await expect(reset).toBeInViewport();
    await reset.click();
    await expect(
      page.getByRole("alertdialog").getByText("キャンセル"),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("alertdialog")).toBeHidden();
    expect(requests).toBe(i - 1);
    const reply = page.waitForResponse(
      (r) => new URL(r.url()).pathname === path,
    );
    await reset.click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "初期化する" })
      .evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });
    const response = await reply;
    expect(response.status()).toBe(204);
    expect(response.headers()["x-mock-reads"]).toBe("0");
    expect(response.headers()["cache-control"]).toContain("no-store");
    expect(requests).toBe(i);
    await expect(page.locator("#settings")).toBeHidden();
    await expect(page.getByText("試用目録を初期化しました。")).toBeVisible();
    await expect(page.getByText("最初の写真を追加")).toBeVisible();
    const stale = await page.request.get(thumb, { headers });
    expect(stale.status()).toBe(404);
    expect(stale.headers()["x-mock-reads"]).toBe("0");
    await page.reload();
    await expect(page.getByText("最初の写真を追加")).toBeVisible();
  }
});
test("reset rejects cross-origin, stale accounts and other household members", async ({
  request,
  baseURL,
}) => {
  const space = { "x-test-space": `trial-${randomUUID()}` };
  const headers = { ...space, origin: String(baseURL), "x-photo-member": "a" };
  const post = (extra = {}) =>
    request.post(path, { headers: { ...headers, ...extra } });
  expect((await request.get("/api/media", { headers: space })).status()).toBe(
    200,
  );
  expect((await request.get(path, { headers })).status()).toBe(404);
  expect((await post({ origin: "https://other.invalid" })).status()).toBe(403);
  expect((await post({ "x-photo-member": "b" })).status()).toBe(403);
  expect((await post({ "x-scenario": "anonymous" })).status()).toBe(401);
  expect((await post({ "x-photo-generation": "0".repeat(32) })).status()).toBe(
    409,
  );
  expect((await post({ "x-scenario": "reassigned" })).status()).toBe(409);
  expect(
    (await post({ "x-scenario": "b", "x-photo-member": "b" })).status(),
  ).toBe(409);
  expect((await post()).status()).toBe(204);
  expect((await post()).status()).toBe(409);
  for (const user of ["a", "b"])
    await request.get("/api/media", {
      headers: { ...space, "x-scenario": user },
    });
  expect((await post()).status()).toBe(409);
  expect((await post({ "x-test-space": randomUUID() })).status()).toBe(409);
});

test("refusal and lost response stay visible in settings without retry", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await page.locator("#openSettings").click();
  await page.locator("#admin summary").click();
  const dialog = page.locator("#settings");
  const reset = dialog.getByRole("button", { name: "試用データを初期化" });
  await reset.click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "初期化する" })
    .click();
  await expect(dialog.getByText(/本人だけが登録/)).toBeInViewport();
  let attempts = 0;
  await page.route("**/api/trial-reset", (route) => {
    attempts++;
    return route.abort();
  });
  await reset.click();
  await page.getByRole("alertdialog").getByText("初期化する").click();
  await expect(dialog.getByText(/再送せず/)).toBeInViewport();
  await expect(reset).toBeDisabled();
  const list = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/media",
  );
  await dialog.getByText("完了").click();
  await list;
  await expect(dialog).toBeHidden();
  expect(attempts).toBe(1);
});
