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

for (const width of [320, 390, 1100]) {
  test(`絞り込みは年移動・取消・同じ月の再選択で通信しない（${width}px）`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
    await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
    const lists: string[] = [];
    page.on("request", (r) => {
      const url = new URL(r.url());
      if (url.pathname === "/api/media") lists.push(url.search);
    });
    await page.goto("/");
    const panel = page.getByRole("dialog", { name: "絞り込み" });
    const label = page.locator("#period");
    await expect(label).toHaveAccessibleName("絞り込み");
    await label.focus();
    await page.keyboard.press("Enter");
    const year = panel.getByLabel("年", { exact: true });
    const previous = panel.getByRole("button", { name: "前年" });
    const next = panel.getByRole("button", { name: "翌年" });
    const month = panel.getByRole("button", { name: "9月", exact: true });
    await expect(panel).toBeVisible();
    const bounds = await panel.boundingBox();
    expect(bounds?.width).toBeLessThanOrEqual(Math.min(width, 480));
    if (width < 600)
      expect((bounds?.y ?? 0) + (bounds?.height ?? 0)).toBeCloseTo(
        page.viewportSize()?.height ?? 0,
        0,
      );
    const buttons = await panel
      .locator(".months button")
      .evaluateAll((bs) => bs.map((b) => b.getBoundingClientRect().toJSON()));
    expect(buttons).toHaveLength(12);
    expect(buttons.every((b) => b.height >= 44 && b.width >= 44)).toBeTruthy();
    expect(new Set(buttons.map((b) => b.x)).size).toBe(3);
    expect(new Set(buttons.map((b) => b.y)).size).toBe(4);
    await year.fill("1");
    await expect(previous).toBeDisabled();
    await year.fill("9999");
    await expect(next).toBeDisabled();
    await year.fill("");
    await expect(month).toBeDisabled();
    await year.fill("2025");
    await previous.click();
    await expect(year).toHaveValue("2024");
    await next.click();
    await expect(year).toHaveValue("2025");
    await page.keyboard.press("Escape");
    await expect(label).toBeFocused();
    await label.click();
    await panel.getByRole("button", { name: "閉じる" }).click();
    await label.click();
    await year.fill("2025");
    expect(lists).toEqual([""]);
    await month.press("Enter");
    await expect(panel).toHaveCount(0);
    await expect(label).toHaveAccessibleName("絞り込み：2025年9月");
    await label.click();
    await expect(month).toHaveAttribute("aria-pressed", "true");
    await month.click();
    await expect(panel).toHaveCount(0);
    await label.click();
    await panel.getByText("全期間", { exact: true }).click();
    await expect(label).toHaveAccessibleName("絞り込み");
    expect(lists).toEqual(["", "?period=2025-09", ""]);
  });
}
test("月の検索中の連打、失敗後の再読み込みと非表示", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await page.setViewportSize({ width: 320, height: 640 });
  const chip = page.locator("#period");
  await expect(chip).toBeVisible();
  const bounds = await chip.boundingBox();
  const first = page.locator("#gallery button").first();
  const tile = await first.boundingBox();
  let reads = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/media?period=2020-02")) reads++;
  });
  await chip.click();
  const gate = Promise.withResolvers<void>();
  await page.route(
    "**/api/media?period=2020-02",
    async (r) => {
      await gate.promise;
      await r.fulfill({ status: 503 });
    },
    { times: 1 },
  );
  await page.locator("#calendar input").fill("2020");
  await page.getByRole("button", { name: "2月", exact: true }).click();
  await expect(chip).toHaveAttribute("aria-busy", "true");
  await expect(chip).toHaveAccessibleName("絞り込み、一覧を読み込み中");
  const ring = chip.locator(".spinner");
  await expect(ring).toHaveAttribute("aria-hidden", "true");
  await expect(ring).toHaveCSS("width", "16px");
  await expect(ring).toHaveCSS("animation-name", "spin");
  expect(await chip.boundingBox()).toEqual(bounds);
  expect(await first.boundingBox()).toEqual(tile);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(ring).toHaveCSS("animation-name", "none");
  await chip.click();
  await expect(page.locator("#calendar")).toBeHidden();
  gate.resolve();
  await expect(page.locator("#retry")).toBeVisible();
  await page.locator("#retry").click();
  await expect(chip).toHaveAccessibleName("絞り込み：2020年2月");
  expect(reads).toBe(2);
  await expect(ring).toHaveCount(0);
  await chip.click();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { value: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#calendar")).toHaveCount(0);
});

test("長い詳細を重ねても写真・閲覧領域・操作バーを動かさず再取得しない", async ({
  page,
}) => {
  await page.route("**/api/media", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: (await response.json()).map((row: Media) =>
        row.id === "dawn"
          ? { ...row, title: `${"photo".repeat(40)}.jpg` }
          : row,
      ),
    });
  });
  let originals = 0;
  page.on("request", (r) => {
    if (r.url().includes("/original")) originals++;
  });
  await page.goto("/");
  await page.locator("[data-id=dawn]").tap();
  await expect(page.locator("#viewer img")).toBeVisible();
  const toggle = page.getByRole("button", { name: "詳細" });
  const info = page.locator("#metadata");
  const geometry = () =>
    page
      .locator("#viewer, #viewer img, #preview footer")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getBoundingClientRect().toJSON()),
      );
  for (const [width, height] of [
    [320, 568],
    [568, 320],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    const before = await geometry();
    await toggle.tap();
    await expect(info).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await geometry()).toEqual(before);
    const panel = await info.boundingBox();
    if (!panel) throw Error();
    expect(panel.y).toBeGreaterThanOrEqual(before[0].top);
    expect(panel.y + panel.height).toBeLessThanOrEqual(
      before[0].top + before[0].height * 0.65,
    );
    expect(await info.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    if (height === 320) {
      await info.focus();
      await page.keyboard.press("End");
      await expect
        .poll(() => info.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(0);
    }
    await toggle.tap();
    await expect(info).toBeHidden();
    expect(await geometry()).toEqual(before);
  }
  expect(originals).toBe(1);
});
