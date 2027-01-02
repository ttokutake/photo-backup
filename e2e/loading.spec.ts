import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

for (const direct of [false, true]) {
  test(`写真は読み込み成功後だけ表示し、詳細を開いても再取得しない（${direct ? "直接表示" : "一時保持"}）`, async ({
    page,
  }) => {
    await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
    if (direct)
      await page.route("**/api/media", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          json: (await response.json()).map((item: object) => ({
            ...item,
            direct: true,
          })),
        });
      });
    const statuses: number[] = [];
    const gates = Array.from({ length: 3 }, () =>
      Promise.withResolvers<void>(),
    );
    let reads = 0;
    await page.route("**/api/media/dawn/original**", async (route) => {
      const index = reads++;
      await gates[index]?.promise;
      if (index === 2)
        return route.fulfill({
          status: 200,
          contentType: "image/jpeg",
          body: "invalid",
        });
      await route.continue();
    });
    page.on("response", (r) => {
      if (r.url().includes("/dawn/original")) statuses.push(r.status());
    });
    let thumbs = 0;
    page.on("request", (req) => {
      if (req.url().includes("/dawn/thumb")) thumbs++;
    });
    await page.goto("/");
    const thumbnail = page.locator("[data-id=dawn] img");
    // WebKit で遅延読み込みの開始と decode が競合しないよう、画像の取得を待つ。
    await expect(thumbnail).toHaveJSProperty("complete", true);
    await expect
      .poll(() => thumbnail.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0);
    await thumbnail.evaluate((el: HTMLImageElement) => el.decode());
    expect(thumbs).toBe(1);
    const img = page.locator("#viewer img");
    const viewer = page.locator("#viewer");
    for (const [i, gate] of gates.entries()) {
      await page.locator("[data-id=dawn]").tap();
      await expect.poll(() => reads).toBe(i + 1);
      await expect(viewer.locator("[aria-busy=true]")).toHaveCSS(
        "opacity",
        "1",
      );
      await expect(
        viewer
          .getByRole("status", { name: "写真を読み込み中" })
          .locator(".spinner"),
      ).toBeVisible();
      await expect(img).toBeHidden();
      const canvas = viewer.locator("canvas");
      await expect(canvas).toBeVisible();
      expect(
        await canvas.evaluate(
          (c: HTMLCanvasElement) =>
            c.getContext("2d")?.getImageData(0, 0, 1, 1).data[3],
        ),
      ).toBe(255);
      const bounds = await canvas.boundingBox();
      await expect(viewer.getByRole("img")).toHaveCount(0);
      await expect(viewer).not.toContainText("読み込めません");
      await expect(viewer.locator("[aria-busy=true]")).toBeVisible();
      const details = page.getByRole("button", { name: "詳細" });
      await details.click();
      gate.resolve();
      if (i === 2) {
        await expect(viewer).toContainText("読み込めません");
        await expect(img).toHaveCount(0);
      } else {
        await expect(img).toBeVisible();
        expect(await img.boundingBox()).toEqual(bounds);
        await expect(img).toHaveAttribute("alt", "夜明けの山");
        await details.click();
      }
      await expect(viewer.locator("[aria-busy=true]")).toHaveCount(0);
      await expect(canvas).toHaveCount(0);
      expect(thumbs).toBe(1);
      await page.keyboard.press("Escape");
    }
    expect(reads).toBe(3);
    expect(statuses).toEqual([200, direct ? 200 : 204, 200]);
  });
}
