import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";

function visibility(page: Page, hidden: boolean) {
  return page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { value, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    return document.querySelectorAll("img,video,#preview,#metadata").length;
  }, hidden);
}
test("別アプリから戻ると本人確認後にスワイプ先の写真だけを開き直す", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await page.locator("[data-id=forest]").tap();
  await page.getByLabel("前へ").click();
  const photo = page.locator("#viewer img");
  await expect(photo).toHaveAttribute("alt", "夜明けの山");
  await expect
    .poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
  await page.getByRole("button", { name: "詳細" }).click();
  await expect(page.locator("#metadata")).toBeVisible();
  expect(await visibility(page, true)).toBe(0);
  const requests: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path.endsWith("/original") || path === "/api/media")
      requests.push(path);
  });
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/media", async (route) => {
    await gate.promise;
    await route.continue();
  });
  await visibility(page, false);
  await expect(page.locator("#loadingTiles")).toBeVisible();
  await expect(photo).toHaveCount(0);
  const restored = page.waitForResponse("**/api/media/dawn/original");
  gate.resolve();
  await expect(photo).toHaveAttribute("alt", "夜明けの山");
  await expect
    .poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
  const original = "/api/media/dawn/original";
  await expect(photo).toHaveAttribute("src", /^blob:/);
  await expect(page.locator("#title")).toHaveText("夜明けの山");
  const hit = await restored;
  expect(hit.status()).toBe(204);
  expect(hit.headers()["x-mock-reads"]).toBe("0");
  expect(requests).toEqual(["/api/media", original]);
  console.log("viewer resume requests", requests.length);
  await page.keyboard.press("Escape");
  await expect(page.locator("#preview")).toHaveCount(0);
  await visibility(page, true);
  await visibility(page, false);
  await expect(page.locator("#pick")).toBeEnabled();
  await expect(page.locator("#preview")).toHaveCount(0);
});
test("動画を開き直しても自動再生しない", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await page.locator("[data-id=dune]").tap();
  const video = page.locator("#viewer video");
  await expect(video).toHaveJSProperty("autoplay", true);
  expect(await visibility(page, true)).toBe(0);
  await visibility(page, false);
  await expect(video).toHaveJSProperty("autoplay", false);
  await expect(video).toHaveJSProperty("paused", true);
  await expect(video).toHaveAttribute("preload", "none");
  // 復帰による一時停止を、利用者が改めて選んだ動画に引き継がない。
  await page.locator("#next").click();
  await page.locator("#prev").click();
  await expect(video).toHaveJSProperty("autoplay", true);
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0);
});
for (const reason of [
  "revoked",
  "expired",
  "b",
  "catalog",
  "reset",
  "error",
  "deleted",
])
  test(`復帰時に古い写真を要求しない：${reason}`, async ({
    page,
    request,
    baseURL,
  }) => {
    const space = { "x-test-space": randomUUID() };
    await page.setExtraHTTPHeaders(space);
    await page.goto("/");
    await page.locator("[data-id=forest]").tap();
    await expect(page.locator("#viewer img")).toHaveAttribute("src", /^blob:/);
    expect(await visibility(page, true)).toBe(0);
    let originals = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/original")) originals++;
    });
    if (reason === "revoked") {
      expect(
        (
          await request.delete("/api/media/forest/share", {
            headers: {
              ...space,
              origin: String(baseURL),
              "x-scenario": "b",
              "x-photo-member": "b",
            },
          })
        ).status(),
      ).toBe(204);
    } else if (reason === "b" || reason === "expired")
      await page.setExtraHTTPHeaders({ ...space, "x-scenario": reason });
    else
      await page.route("**/api/media", async (route) => {
        if (reason === "error") return route.abort();
        const response = await route.fetch();
        const headers = response.headers();
        if (reason === "catalog")
          headers["x-photo-catalog-id"] = "1".repeat(64);
        if (reason === "reset") headers["x-photo-generation"] = randomUUID();
        if (reason === "deleted") return route.fulfill({ response, json: [] });
        await route.fulfill({ response, headers });
      });
    await visibility(page, false);
    if (reason === "error" || reason === "expired")
      await expect(page.locator("#retry")).toBeVisible();
    else await expect(page.locator("#pick")).toBeEnabled();
    await expect(page.locator("#preview")).toHaveCount(0);
    expect(originals).toBe(0);
  });

test("単体の照合でも現在の本人と共有範囲だけを返す", async ({
  request,
  baseURL,
}) => {
  const headers = { "x-test-space": randomUUID() };
  const get = (item: string) =>
    request.get("/api/media", { headers, params: { item } });
  expect((await get("../night")).status()).toBe(400);
  expect(await (await get("night")).json()).toEqual([]);
  expect(await (await get("forest")).json()).toMatchObject([
    { id: "forest", mine: false },
  ]);
  expect(
    (
      await request.delete("/api/media/forest/share", {
        headers: {
          ...headers,
          origin: String(baseURL),
          "x-scenario": "b",
          "x-photo-member": "b",
        },
      })
    ).status(),
  ).toBe(204);
  expect(await (await get("forest")).json()).toEqual([]);
});
