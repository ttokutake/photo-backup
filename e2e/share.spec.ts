import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { Media } from "../shared/media";

test("選択した自分の未共有の写真と動画だけを1回で共有する", async ({
  page,
  request,
  baseURL,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const space = { "x-test-space": randomUUID() };
  const headers = { ...space, Origin: String(baseURL), "X-Photo-Member": "a" };
  await page.setExtraHTTPHeaders(space);
  expect(
    (await request.delete("/api/media/dune/share", { headers })).status(),
  ).toBe(204);
  await page.goto("/");
  const dawn = page.locator("[data-id=dawn]");
  const dune = page.locator("[data-id=dune]");
  const forest = page.locator("[data-id=forest]");
  await forest.press("Shift+Enter");
  const share = page
    .locator("#selection")
    .getByRole("button", { name: "共有", exact: true });
  await expect(share).toBeDisabled();
  await expect(page.locator("#selection")).not.toContainText(
    /全選択|選択を表示/,
  );
  await dawn.tap();
  await dune.tap();
  await expect(page.locator("output")).toHaveText("3件選択中");
  await expect(share).toBeInViewport();
  const calls: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/")) calls.push(new URL(r.url()).pathname);
  });
  await share.tap();
  await expect(
    page.getByRole("alertdialog").getByText("キャンセル"),
  ).toBeFocused();
  await page.getByRole("alertdialog").getByText("キャンセル").click();
  await expect(page.getByRole("alertdialog")).toBeHidden();
  expect(calls).toEqual([]);
  const sent = page.waitForRequest("**/api/shares");
  await share.tap();
  await expect(page.getByRole("alertdialog")).toContainText("2件");
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "共有する" })
    .click();
  expect((await sent).postDataJSON().sort()).toEqual(["dawn", "dune"]);
  const toast = page.locator("#library > .toast");
  await expect(toast).toHaveText("2件を相手に共有しました。");
  await expect(toast).toHaveRole("status");
  await expect(toast).toBeInViewport({ ratio: 1 });
  await expect(toast).toHaveCSS("pointer-events", "none");
  await expect(page.locator("#selection")).toBeHidden();
  for (const tile of [dawn, dune])
    await expect(tile).toHaveAttribute("aria-label", /共有中/);
  await dawn.press("Shift+Enter");
  await expect(toast).toBeEmpty();
  await dune.tap();
  const revoke = page
    .locator("#selection")
    .getByRole("button", { name: "共有解除" });
  await expect(revoke).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#selection")).toHaveJSProperty("scrollWidth", 320);
  expect(calls).toEqual(["/api/shares"]);
  const other = await request.get("/api/media", {
    headers: { ...space, "x-scenario": "b" },
  });
  const items: Media[] = await other.json();
  expect(
    items
      .filter((m) => !m.mine)
      .map((m) => m.id)
      .sort(),
  ).toEqual(["dawn", "dune"]);
  await forest.tap();
  await revoke.tap();
  const question = page.getByRole("alertdialog");
  await expect(question).toContainText("2件");
  await question.getByText("キャンセル").click();
  await expect(page.locator("output")).toHaveText("3件選択中");
  expect(calls).toEqual(["/api/shares"]);
  const removal = page.waitForRequest("**/api/shares");
  await revoke.tap();
  await question.getByRole("button", { name: "共有を解除する" }).click();
  const sentRemoval = await removal;
  expect(sentRemoval.method()).toBe("DELETE");
  expect(sentRemoval.postDataJSON().sort()).toEqual(["dawn", "dune"]);
  await expect(toast).toHaveText("2件の共有を解除しました。");
  await expect(page.locator("#selection")).toBeHidden();
  expect(calls).toEqual(["/api/shares", "/api/shares"]);
  for (const tile of [dawn, dune])
    await expect(tile).not.toHaveAttribute("aria-label", /共有中/);
  await expect(forest).toBeVisible();
  for (const variant of ["original", "thumb", "download"]) {
    const res = await request.get(`/api/media/dawn/${variant}`, {
      headers: { ...space, "x-scenario": "b" },
    });
    expect(res.status()).toBe(404);
    expect(res.headers()["x-mock-reads"]).toBe("0");
  }
  await page.reload();
  await expect(dune).toBeVisible();
  await expect(dune).not.toHaveAttribute("aria-label", /共有中/);
});
test("共有の応答が失われても再送せず一覧で確認する", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  const dawn = page.locator("[data-id=dawn]");
  await dawn.press("Shift+Enter");
  await page.locator("[data-id=dune]").click();
  await page.locator("[data-id=forest]").click();
  let calls = 0;
  await page.route("**/api/shares", async (route) => {
    calls++;
    expect(route.request().method()).toBe("PUT");
    expect(route.request().postDataJSON()).toEqual(["dawn"]);
    expect((await route.fetch()).status()).toBe(204);
    await route.abort();
  });
  await page.locator("#selection").getByText("共有", { exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "共有する" })
    .click();
  await expect(page.getByText(/残りは一覧で/)).toBeVisible();
  await expect(dawn).toHaveAttribute("aria-label", /共有中/);
  expect(calls).toBe(1);
});
test("別人や無効な項目を含む共有は全件拒否し、同時に同じ共有をしても解除しない", async ({
  request,
  baseURL,
}) => {
  const space = { "x-test-space": randomUUID() };
  const generation = (
    await request.get("/api/media", { headers: space })
  ).headers()["x-photo-generation"];
  const headers = {
    ...space,
    "X-Photo-Member": "a",
    Origin: String(baseURL),
    "X-Photo-Generation": generation,
  };
  const put = async (data: string[], extra = {}) =>
    (
      await request.put("/api/shares", {
        headers: { ...headers, ...extra },
        data,
      })
    ).status();
  for (const scenario of ["anonymous", "expired"])
    expect(await put(["dawn"], { "x-scenario": scenario })).toBe(401);
  expect(await put(["dawn"], { "x-scenario": "b" })).toBe(403);
  expect(await put(["dawn"], { Origin: "https://other.invalid" })).toBe(403);
  expect(await put(["dawn"], { "X-Photo-Generation": randomUUID() })).toBe(403);
  for (const invalid of [
    [],
    ["dawn", "dawn"],
    ["../dawn"],
    Array.from({ length: 49 }, (_, i) => String(i)),
  ])
    expect(await put(invalid)).toBe(400);
  for (const id of ["forest", "night", "missing"])
    expect(await put(["dawn", id])).toBe(404);
  const visible = async () => {
    const items: Media[] = await (
      await request.get("/api/media", {
        headers: { ...space, "x-scenario": "b" },
      })
    ).json();
    return items.some((item) => item.id === "dawn");
  };
  expect(await visible()).toBe(false);
  expect(await Promise.all([put(["dawn"]), put(["dawn"])])).toEqual([204, 204]);
  const revoke = async (data: string[], extra = {}) =>
    (
      await request.delete("/api/shares", {
        headers: { ...headers, ...extra },
        data,
      })
    ).status();
  expect(await revoke(["dawn", "forest"])).toBe(404);
  expect(await revoke(["dawn"], { "X-Photo-Generation": randomUUID() })).toBe(
    403,
  );
  expect(await revoke(["dawn"], { "x-scenario": "expired" })).toBe(401);
  expect(await revoke(["dawn"], { "x-scenario": "b" })).toBe(403);
  expect(await revoke(["dawn"], { Origin: "https://other.invalid" })).toBe(403);
  expect(await visible()).toBe(true);
  expect(await Promise.all([revoke(["dawn"]), revoke(["dawn"])])).toEqual([
    204, 204,
  ]);
  expect(await visible()).toBe(false);
  expect(await put(["dawn"])).toBe(204);
  expect(
    (await request.delete("/api/media/dawn/share", { headers })).status(),
  ).toBe(204);
  expect(await visible()).toBe(false);
});

for (const revoke of [false, true]) {
  const label = revoke ? "共有解除" : "共有";
  test(`${label}は48件ずつ送り、途中で拒否されたら後続も再送も行わない`, async ({
    page,
  }) => {
    const sizes: number[] = [];
    let lists = 0;
    await page.route("**/api/media", async (route) => {
      const response = await route.fetch();
      if (++lists > 1) return route.fulfill({ response });
      const sample = (await response.json()).find(
        (m: Media) => m.id === "dawn",
      );
      await route.fulfill({
        response,
        json: Array.from({ length: 97 }, (_, i) => ({
          ...sample,
          shared: revoke,
          preview: false,
          id: `sample-${i}`,
        })),
      });
    });
    await page.route("**/api/shares", async (route) => {
      expect(route.request().method()).toBe(revoke ? "DELETE" : "PUT");
      sizes.push(route.request().postDataJSON().length);
      await route.fulfill({ status: sizes.length === 1 ? 204 : 403 });
    });
    await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
    await page.goto("/");
    const tiles = page.locator("section button");
    await tiles.first().press("Shift+Enter");
    await tiles.evaluateAll((nodes) => {
      for (const node of nodes.slice(1)) (node as HTMLButtonElement).click();
    });
    await expect(page.locator("#selection output")).toHaveText("97件選択中");
    await page.locator("#selection").getByText(label, { exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: revoke ? "共有を解除する" : "共有する" })
      .click();
    await expect(
      page.getByText(`48 / 97件の${label}を確認しました。`, { exact: false }),
    ).toBeVisible();
    await expect(page.locator(".toast")).toBeEmpty();
    await expect(tiles).toHaveCount(3);
    expect(lists).toBe(2);
    expect(sizes).toEqual([48, 48]);
  });
}
test("選択件数は左、操作は右にまとめ、取消や選択終了では通信しない", async ({
  page,
}) => {
  // load 後に始まる初回の遅延取得と、操作による追加通信を区別する。
  const requests: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith("/api/")) requests.push(path);
  });
  await page.goto("/");
  await expect
    .poll(() => requests.slice().sort())
    .toEqual([
      "/api/media",
      "/api/media/dawn/thumb",
      "/api/media/dune/thumb",
      "/api/media/forest/thumb",
    ]);
  const bar = page.locator("#selection");
  await page.locator("[data-id=dawn]").press("Shift+Enter");
  const buttons = bar.getByRole("button");
  await expect(buttons).toHaveText(["共有", "削除", "選択終了"]);
  await expect(bar.locator("output")).toHaveText("1件選択中");
  for (const width of [320, 360, 390, 1024]) {
    await page.setViewportSize({ width, height: 700 });
    const rects = await bar
      .locator("output, button")
      .evaluateAll((els) =>
        els.map((el) => el.getBoundingClientRect().toJSON()),
      );
    const [count, share, , end] = rects;
    const box = await bar.boundingBox();
    if (!box) throw Error();
    expect(count.left - box.x).toBe(10);
    expect(share.left - count.right).toBeGreaterThanOrEqual(6);
    expect(end.right).toBeLessThanOrEqual(width);
    expect(box.x + box.width - end.right).toBeCloseTo(10);
    for (const [i, rect] of rects.slice(1).entries()) {
      expect(rect.height).toBeGreaterThanOrEqual(44);
      expect(rect.width).toBeGreaterThanOrEqual(44);
      expect(rect.top).toBe(share.top);
      expect(rect.left - rects[i].right).toBeGreaterThanOrEqual(6);
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
  for (const name of ["共有", "削除"]) {
    await bar.getByRole("button", { name }).tap();
    await page.getByRole("alertdialog").getByText("キャンセル").tap();
  }
  await bar.getByText("選択終了").tap();
  await expect(bar).toBeHidden();
  expect(requests).toHaveLength(4);
});
