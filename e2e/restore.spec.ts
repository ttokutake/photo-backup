import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";

async function visibility(page: Page, hidden: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { value, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  if (hidden)
    await expect(
      page.locator(
        "dialog[open], img,video,#metadata,#catalog,#gallery button",
      ),
    ).toHaveCount(0);
  else
    await expect(
      page.locator("#period,#selection:not([hidden])"),
    ).toBeVisible();
}
test("選択とフィルターは残し、確認と書き込みは再開しない", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await page.locator("nav").getByText("写真").click();
  const item = page.locator("[data-id=dawn]");
  await item.press("Shift+Enter");
  let lists = 0;
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") writes.push(r.method());
    else if (r.url().endsWith("/api/media")) lists++;
  });
  for (const name of ["共有", "削除"]) {
    await page.locator("#selection").getByText(name, { exact: true }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await visibility(page, true);
    await visibility(page, true);
    await visibility(page, false);
    await expect(item).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("output")).toHaveText("1件選択中");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
  }
  await page.getByText("選択終了").click();
  await expect(page.locator("nav").getByText("写真")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(lists).toBe(2);
  expect(writes).toEqual([]);
});
test("設定・追加・年入力と閲覧の詳細は復帰し、制限解除や初期化は取り消す", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  const resume = async () => {
    await visibility(page, true);
    await visibility(page, false);
  };
  await page.locator("#pick").click();
  await resume();
  await expect(page.locator("#pickFiles")).toBeVisible();
  await page.locator("#dismiss").click();
  await page.locator("#openSettings").click();
  await page.locator("#wifi").check();
  await page.locator("#wifi").click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await resume();
  await expect(page.locator("#wifi")).toBeChecked();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.locator("#admin summary").click();
  await page.getByText("試用データを初期化", { exact: true }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await resume();
  await expect(page.locator("#settings")).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.locator("#settings form button").click();
  await page.locator("#period").click();
  await page.locator("#calendar input").fill("1991");
  await resume();
  await expect(page.locator("#calendar input")).toHaveValue("1991");
  await page.keyboard.press("Escape");
  await page.locator("[data-id=dawn]").tap();
  await page.getByRole("button", { name: "詳細" }).click();
  await resume();
  await expect(page.locator("#title")).toHaveText("夜明けの山");
  await page.getByLabel("次へ", { exact: true }).click();
  await expect(page.locator("#metadata")).toHaveCount(0);
});
for (const reason of [
  "revoked",
  "catalog",
  "generation",
  "error",
  "member",
  "deleted",
])
  test(`復帰時は現在の権限で選択を照合する：${reason}`, async ({ page }) => {
    await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
    await page.goto("/");
    await page.locator("[data-id=dawn]").press("Shift+Enter");
    await page.locator("[data-id=forest]").tap();
    await visibility(page, true);
    if (reason === "member")
      await page.setExtraHTTPHeaders({ "x-scenario": "b" });
    else
      await page.route("**/api/media", async (route) => {
        if (reason === "error") return route.abort();
        const response = await route.fetch();
        const headers = response.headers();
        if (reason === "generation")
          headers["x-photo-generation"] = randomUUID();
        if (reason === "catalog")
          headers["x-photo-catalog-id"] = "a".repeat(64);
        const json = (await response.json()).filter((item: { id: string }) =>
          reason === "revoked" ? item.id !== "forest" : reason !== "deleted",
        );
        await route.fulfill({ response, headers, json });
      });
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { value: false });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    if (reason === "error") await expect(page.locator("#retry")).toBeVisible();
    else await expect(page.locator("#pick")).toBeEnabled();
    if (reason === "revoked") {
      await expect(page.locator("output")).toHaveText("1件選択中");
      await expect(page.locator("[data-id=dawn]")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    } else await expect(page.locator("#selection")).toBeHidden();
  });

test("複数の指定でも未共有の原本を返さず、不正な指定と49件以上は拒否する", async ({
  request,
}) => {
  const headers = { "x-test-space": randomUUID() };
  const query = (ids: string[]) =>
    request.get(`/api/media?${ids.map((id) => `item=${id}`).join("&")}`, {
      headers,
    });
  const visible = await query(["night", "forest", "dawn"]);
  expect(
    (await visible.json()).map((m: { id: string }) => m.id).sort(),
  ).toEqual(["dawn", "forest"]);
  expect((await query(["dawn", "../night"])).status()).toBe(400);
  expect((await query(Array(49).fill("dawn"))).status()).toBe(400);
});

test("閲覧中の共有通知は5秒で消え、解除後の通知は復帰時に再表示しない", async ({
  page,
}) => {
  const start = Date.UTC(2030, 0, 1);
  await page.clock.install({ time: new Date(start - 60000) });
  await page.clock.pauseAt(new Date(start));
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await page.locator("[data-id=dawn]").tap();
  const toast = page.locator("#preview .toast");
  const share = page.locator("#share");
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") writes.push(r.method());
  });
  await share.click();
  await expect(toast).toHaveText("相手に共有しました。");
  await expect(toast).toBeInViewport();
  await page.clock.fastForward(4999);
  await expect(toast).toBeVisible();
  await page.clock.fastForward(1);
  await expect(toast).toBeEmpty();
  await share.click();
  await expect(toast).toHaveText("共有を解除しました。");
  await visibility(page, true);
  await visibility(page, false);
  await expect(share).toHaveText("相手に共有");
  await expect(toast).toBeEmpty();
  expect(writes).toEqual(["PUT", "DELETE"]);
});
