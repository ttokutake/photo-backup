import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

async function visibility(page: Page, hidden: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { value, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  if (hidden)
    await expect(
      page.locator("dialog[open],img,video,#gallery button"),
    ).toHaveCount(0);
}

async function start(page: Page) {
  const tiles = page.locator("section button[data-id]");
  const ids = await tiles.evaluateAll((buttons) =>
    buttons.map((el) => el.getAttribute("data-id")),
  );
  await tiles.first().press("Shift+Enter");
  await tiles.nth(1).tap();
  await page.locator("#selection .remove").click();
  await page
    .getByRole("alertdialog")
    .getByText("削除する", { exact: true })
    .click();
  return ids.slice(0, 2);
}

test("削除応答の保留中に複数回復帰しても、確認済みの残りだけを順に削除する", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": `trial-${randomUUID()}` });
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  await page
    .locator("#files")
    .setInputFiles(["tests/fixtures/night.jpg", "tests/fixtures/dune.mp4"]);
  await page.locator("#begin").click();
  await expect(page.locator("section button")).toHaveCount(2);
  const gate = Promise.withResolvers<void>();
  const ids: string[] = [];
  let lists = 0;
  page.on("request", (r) => {
    if (r.method() === "DELETE") ids.push(r.url().split("/").pop() ?? "");
    else if (r.url().includes("/api/media") && !r.url().includes("/thumb"))
      lists++;
  });
  // 合成 B2 と目録の削除を完了させ、ブラウザーへの応答だけを遅らせる。
  await page.route("**/api/media/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    const response = await route.fetch();
    if (ids.length === 1) await gate.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  const expected = await start(page);
  try {
    await expect.poll(() => ids.length).toBe(1);
    for (let n = 0; n < 2; n++) {
      await visibility(page, true);
      await visibility(page, false);
      await expect(page.locator("#pick")).toBeEnabled();
      expect(ids).toEqual(expected.slice(0, 1));
    }
  } finally {
    gate.resolve();
  }
  await expect(page.locator(".toast")).toHaveText("2件を削除しました。");
  expect(ids).toEqual(expected);
  expect(lists).toBe(2);
  await expect(page.locator("section button")).toHaveCount(0);
  for (const id of ids)
    expect(
      readFileSync(`.seed/${id}.trace`, "utf8").match(/versions/g),
    ).toHaveLength(2);
});

for (const mode of [
  "完了済み",
  "未着",
  "他人の項目",
  "再試行失敗",
  "権限不足",
]) {
  test(`削除中に画面を離れ24時間後に復帰：${mode}`, async ({ page }) => {
    const now = Date.now();
    await page.clock.setFixedTime(now);
    await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
    await page.goto("/");
    await expect(page.locator("[data-id=dawn]")).toBeVisible();
    const calls: string[] = [];
    const checks: string[] = [];
    const gate = Promise.withResolvers<void>();
    await page.route("**/api/media/*", async (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      calls.push(route.request().url().split("/").pop() ?? "");
      if (calls.length === 1) {
        await gate.promise;
        if (mode === "権限不足") return route.fulfill({ status: 424 });
        return route.abort();
      }
      if (mode === "再試行失敗") return route.abort();
      await route.fulfill({ status: 204 });
    });
    await page.route("**/api/media?item=*", async (route) => {
      checks.push(
        new URL(route.request().url()).searchParams.get("item") ?? "",
      );
      const response = await route.fetch();
      const json =
        mode === "完了済み"
          ? []
          : (await response.json()).map((row: object) => ({
              ...row,
              mine: mode !== "他人の項目",
            }));
      await route.fulfill({ response, json });
    });
    const [first, next] = await start(page);
    await expect.poll(() => calls.length).toBe(1);
    await visibility(page, true);
    const settled =
      mode === "権限不足"
        ? page.waitForResponse((r) => r.request().method() === "DELETE")
        : page.waitForEvent("requestfailed", (r) => r.method() === "DELETE");
    gate.resolve();
    await settled;
    expect(calls).toEqual([first]);
    expect(checks).toEqual([]);
    await page.clock.setFixedTime(now + 24 * 60 * 60 * 1000);
    await visibility(page, false);
    if (mode === "完了済み" || mode === "未着") {
      await expect(page.locator(".toast")).toHaveText("2件を削除しました。");
      expect(calls).toEqual(
        mode === "完了済み" ? [first, next] : [first, first, next],
      );
    } else {
      await expect(page.getByText(/0 \/ 2件の削除を確認/)).toBeVisible();
      await expect(page.locator(".toast")).toBeEmpty();
      expect(calls).toEqual(mode === "再試行失敗" ? [first, first] : [first]);
    }
    expect(checks).toEqual(mode === "権限不足" ? [] : [first]);
  });
}

for (const mode of [
  "本人",
  "目録",
  "初期化",
  "認証失効",
  "31分後",
  "72時間後",
  "中止",
  "再読込",
]) {
  const resume = mode === "31分後" || mode === "72時間後";
  test(`画面復帰時に確認済みの残りを${resume ? "再開する" : "送信しない"}：${mode}`, async ({
    page,
  }) => {
    const now = Date.now();
    await page.clock.setFixedTime(now);
    await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
    await page.goto("/");
    await expect(page.locator("[data-id=dawn]")).toBeVisible();
    const writes: string[] = [];
    const gate = Promise.withResolvers<void>();
    await page.route("**/api/media/*", async (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      writes.push(route.request().url().split("/").pop() ?? "");
      await gate.promise;
      await route.fulfill({ status: 204 }).catch(() => {});
    });
    const expected = await start(page);
    await expect.poll(() => writes.length).toBe(1);
    if (mode === "中止") await page.getByText("残りの削除を中止").click();
    await visibility(page, true);
    if (mode === "再読込") {
      await page.reload();
      gate.resolve();
    } else {
      const done = page.waitForResponse(
        (r) => r.request().method() === "DELETE",
      );
      gate.resolve();
      await done;
      await page.clock.setFixedTime(
        now + (mode === "31分後" ? 31 : 72 * 60) * 60 * 1000,
      );
      expect(writes).toEqual(expected.slice(0, 1));
      if (mode === "本人")
        await page.setExtraHTTPHeaders({ "x-scenario": "b" });
      if (mode === "初期化" || mode === "目録" || mode === "認証失効")
        await page.route("**/api/media", async (route) => {
          if (mode === "認証失効") return route.fulfill({ status: 401 });
          const response = await route.fetch();
          const headers = response.headers();
          if (mode === "目録") headers["x-photo-catalog-id"] = "f".repeat(64);
          else headers["x-photo-generation"] = randomUUID();
          await route.fulfill({ response, headers });
        });
      await visibility(page, false);
    }
    if (mode === "認証失効") await expect(page.locator("#retry")).toBeVisible();
    else await expect(page.locator("#pick")).toBeEnabled();
    if (resume) {
      await expect(page.locator(".toast")).toHaveText("2件を削除しました。");
      expect(writes).toEqual(expected);
      return;
    }
    if (mode === "中止")
      await expect(
        page.getByText(
          /1 \/ 2件の削除を確認しました。残りの削除を中止しました。/,
        ),
      ).toBeVisible();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(page.locator(".toast")).toBeEmpty();
    expect(writes).toEqual(expected.slice(0, 1));
  });
}
