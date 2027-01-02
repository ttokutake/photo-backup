import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { Media } from "../shared/media";

test.use({ timezoneId: "America/Los_Angeles" });

test("見出しごとに選択・解除し、他の日と絞り込み、所有者の制限を保つ", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.route("**/api/media", async (route) => {
    const response = await route.fetch();
    const rows: Media[] = await response.json();
    const same = rows.map((row) => ({
      ...row,
      preview: false,
      captured: "2026-05-06T23:59:59+09:00",
    }));
    await route.fulfill({
      response,
      json: [
        { ...same[0], id: "tomorrow", captured: "2026-05-07T00:00:00+09:00" },
        ...same,
        { ...same[0], id: "removing", deleting: true },
        { ...same[0], id: "unknown", captured: undefined },
      ],
    });
  });
  const calls: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/")) calls.push(new URL(r.url()).pathname);
  });
  await page.goto("/");
  const day = page.locator('[data-date="2026-05-06"] .dayHeading button');
  const count = page.locator("output");
  const dawn = page.locator("[data-id=dawn]");
  await expect(dawn).toBeVisible();
  await expect(day).toHaveCount(0);
  await dawn.press("Shift+Enter");
  await expect(day).toHaveAccessibleName("2026年5月6日、この日を選択");
  await expect(
    page.locator("[data-date=unknown] .dayHeading button"),
  ).toHaveCount(0);
  for (const width of [320, 390, 1024]) {
    await page.setViewportSize({ width, height: 700 });
    const bounds = await day.evaluate((b) => {
      const rect = b.getBoundingClientRect();
      const title = b.previousElementSibling?.getBoundingClientRect();
      return (
        rect.height >= 44 &&
        rect.width >= 44 &&
        !!title &&
        title.right < rect.left &&
        rect.right <= innerWidth &&
        title.top >= rect.top &&
        title.bottom <= rect.bottom
      );
    });
    expect(bounds).toBe(true);
  }
  await day.press("Enter");
  await expect(count).toHaveText("3件選択中");
  await expect(day).toBeFocused();
  await expect(page.locator("#selection .remove")).toHaveCount(0);
  await page.locator("#selection .share").click();
  await expect(page.getByRole("alertdialog")).toContainText("未共有分1件");
  await page.getByText("キャンセル", { exact: true }).click();
  await page.locator("[data-id=tomorrow]").tap();
  await expect(count).toHaveText("4件選択中");
  await day.tap();
  await expect(count).toHaveText("1件選択中");
  await expect(page.locator("[data-id=tomorrow]")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByText("選択終了").tap();
  for (const [label, id, expected] of [
    ["写真", "dawn", "2"],
    ["動画", "dune", "1"],
    ["共有中", "forest", "2"],
  ]) {
    await page.locator("nav").getByText(label, { exact: true }).click();
    await page.locator(`[data-id=${id}]`).press("Shift+Enter");
    if (expected !== "1") await day.tap();
    await expect(count).toHaveText(`${expected}件選択中`);
    await expect(day).toHaveText("この日を解除");
    await day.tap();
    await expect(page.locator("#selection")).toBeHidden();
  }
  expect(calls).toEqual(["/api/media"]);
});

test("日別の続きが読めなければ部分選択せず、世代変更時は表示を破棄する", async ({
  page,
}) => {
  let attempt = 0;
  await page.route("**/api/media*", async (route) => {
    const response = await route.fetch({
      url: new URL("/api/media", route.request().url()).href,
    });
    const rows: Media[] = await response.json();
    const headers = response.headers();
    if (new URL(route.request().url()).searchParams.has("day")) {
      if (++attempt === 1) return route.fulfill({ status: 503 });
      headers["x-photo-generation"] = "changed";
    } else {
      headers["x-continues-day"] = "2024-01-01";
      headers["x-next"] = "12024-01-01|dawn";
    }
    await route.fulfill({
      headers,
      json: rows.map((item) => ({
        ...item,
        captured: "2024-01-01",
        preview: false,
      })),
    });
  });
  await page.goto("/");
  await page.locator("[data-id=dawn]").press("Shift+Enter");
  const day = page.locator(".dayHeading button");
  await day.tap();
  await expect(page.locator(".toast")).toContainText("続きが読み込めません");
  await expect(page.locator("output")).toHaveText("1件選択中");
  await day.tap();
  await expect(page.locator("#retry")).toBeVisible();
  await expect(page.locator("[data-id]")).toHaveCount(0);
  expect(attempt).toBe(2);
});
