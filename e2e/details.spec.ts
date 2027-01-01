import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { Media } from "../shared/media";

test.use({
  viewport: { width: 320, height: 640 },
  timezoneId: "America/Los_Angeles",
});
test("詳細欄だけを日本時間で表示し、時差や時刻のない値は動かさない", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  let captured: string | undefined;
  await page.route("**/api/media", async (route) => {
    const response = await route.fetch();
    const rows: Media[] = await response.json();
    await route.fulfill({
      response,
      json: rows.map((row) => ({ ...row, captured })),
    });
  });
  const requests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/")) requests.push(req.url());
  });
  for (const [id, source, expected, action] of [
    ["dawn", "2025-12-31T15:00:00Z", "撮影 2026-01-01 00:00:00", "相手に共有"],
    [
      "dune",
      "2024-03-01T01:02:03+12:00",
      "撮影 2024-02-29 22:02:03",
      "共有を解除",
    ],
    ["forest", "2025-05-31T23:45:06-04:00", "撮影 2025-06-01 12:45:06", null],
    ["dawn", "2025-12-31T23:59:59", "撮影 2025-12-31 23:59:59", "相手に共有"],
    ["dune", "2025-12-31", "撮影 2025-12-31", "共有を解除"],
    ["forest", undefined, "撮影日不明", null],
  ] as const) {
    captured = source;
    await page.goto("/");
    const tile = page.locator(`[data-id="${id}"]`);
    if (source?.endsWith("Z"))
      await expect(page.locator("section h2")).toHaveText("2025年12月31日");
    await tile.tap();
    await expect(page.locator("#viewer img,#viewer video")).toBeVisible();
    const before = requests.filter(
      (url) => !url.endsWith("/original") && !url.includes("/thumb"),
    ).length;
    await page.getByRole("button", { name: "詳細" }).click();
    const info = page.locator("#metadata");
    await expect(info.locator("p")).toHaveText(
      `${expected}保存日 ${id === "forest" ? "2026-04-18" : "2026-05-06"}`,
    );
    await expect(info).not.toContainText(/写真|動画|共有|自分のみ|JST|UTC/);
    if (action) await expect(page.locator("#share")).toHaveText(action);
    else await expect(page.locator("#share")).toHaveCount(0);
    await expect(info.locator("button,a")).toHaveCount(0);
    await expect(page.locator("#preview footer .remove")).toHaveCount(
      action ? 1 : 0,
    );
    expect(
      await page.locator("#preview footer").evaluate((el) => {
        const buttons = Array.from(el.querySelectorAll("button,a")).map((b) =>
          b.getBoundingClientRect(),
        );
        return buttons.every(
          (b, i) =>
            b.width >= 44 &&
            b.height >= 44 &&
            b.left >= 0 &&
            b.right <= innerWidth &&
            (!i || b.left >= buttons[i - 1].right + 4),
        );
      }),
    ).toBe(true);
    expect(
      requests.filter(
        (url) => !url.endsWith("/original") && !url.includes("/thumb"),
      ),
    ).toHaveLength(before);
  }
});

test("絞り込みは選択後の年月を示し、全期間で元に戻る", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  const lists: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname === "/api/media") lists.push(url.search);
  });
  await page.goto("/");
  const panel = page.locator("#calendar");
  const label = panel.locator("summary");
  await expect(label).toHaveText("絞り込み");
  await label.click();
  await panel.locator("input").fill("2025");
  await panel.locator("select").selectOption("09");
  expect(lists).toEqual([""]);
  await panel.getByText("表示", { exact: true }).click();
  await expect(label).toHaveText("2025年9月");
  await expect(label).toHaveAttribute("aria-label", "絞り込み：2025年9月");
  await label.click();
  await panel.getByText("全期間", { exact: true }).click();
  await expect(label).toHaveText("絞り込み");
  expect(lists).toEqual(["", "?period=2025-09", ""]);
});
