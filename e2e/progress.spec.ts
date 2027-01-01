import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { block } from "../shared/backup";

const jpeg = "tests/fixtures/night.jpg";
async function setup(page: Page, type?: string) {
  await page.addInitScript((value) => {
    const network = Object.assign(new EventTarget(), {
      type: value,
      effectiveType: "4g",
    });
    Object.defineProperty(navigator, "connection", {
      value: value ? network : undefined,
    });
    window.addEventListener("test-network", (event) => {
      network.type = (event as CustomEvent).detail;
      network.dispatchEvent(new Event("change"));
    });
  }, type);
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
}
function change(page: Page, type: string) {
  return page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent("test-network", { detail }));
  }, type);
}
async function enableWifi(page: Page) {
  const pending = await page.locator("#addition").isVisible();
  if (pending) await page.locator("#dismiss").click();
  await page.locator("#openSettings").click();
  await expect(page.locator("#networkStatus")).toBeHidden();
  await page
    .getByRole("checkbox", { name: "Wi-Fi接続時のみアップロード" })
    .check();
  await page.locator("#settings form button").click();
  if (pending) await page.locator("#pick").click();
  await expect(page.locator("#wifi")).toBeHidden();
}
test("Wi-Fi only fails closed without type support and normal mode still works", async ({
  page,
}) => {
  await setup(page);
  let writes = 0;
  page.on("request", (r) => {
    if (r.method() !== "GET") writes++;
  });
  await page.locator("#files").setInputFiles(jpeg);
  await expect(page.locator("#wifi")).not.toBeChecked();
  await enableWifi(page);
  await expect(page.locator("#connection")).toContainText("確認できない");
  await expect(page.locator("#begin")).toBeDisabled();
  await page.reload();
  await expect(page.locator("#pick")).toBeEnabled();
  await page.locator("#files").setInputFiles(jpeg);
  await expect(page.locator("#wifi")).toBeChecked();
  await expect(page.locator("#begin")).toBeDisabled();
  expect(writes).toBe(0);
  await page.locator("#dismiss").click();
  await page.locator("#openSettings").click();
  await page.locator("#wifi").click();
  await expect(
    page.getByRole("alertdialog").getByText("キャンセル"),
  ).toBeFocused();
  await page.getByRole("alertdialog").getByText("キャンセル").click();
  await expect(page.getByRole("alertdialog")).toBeHidden();
  await expect(page.locator("#wifi")).toBeChecked();
  await page.locator("#wifi").click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "解除する" })
    .click();
  await page.locator("#settings form button").click();
  await page.locator("#pick").click();
  await page.locator("#begin").click();
  await expect(page.locator("#stage")).toHaveText("処理完了 100%");
  expect(writes).toBe(3);
  await expect(page.locator("#wifi")).not.toBeChecked();
});
test("connection loss aborts an in-flight part and requires explicit resume", async ({
  page,
}) => {
  await setup(page, "cellular");
  const buffer = Buffer.concat([
    readFileSync("tests/fixtures/dune.mp4"),
    Buffer.alloc(block),
  ]);
  await page
    .locator("#files")
    .setInputFiles({ name: "film.mp4", mimeType: "video/mp4", buffer });
  await expect(page.locator("#wifi")).not.toBeChecked();
  await enableWifi(page);
  const button = page.locator("#begin");
  await expect(button).toBeDisabled();
  await change(page, "unknown");
  await expect(button).toBeDisabled();
  await change(page, "wifi");
  const parts: string[] = [];
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/uploads/*/*", async (route) => {
    const part = route.request().url().split("/").pop() || "";
    parts.push(part);
    if (parts.length === 2) {
      await gate.promise;
      await route.abort().catch(() => {});
    } else await route.continue();
  });
  await button.click();
  await expect.poll(() => parts.length, { timeout: 12000 }).toBe(2);
  await expect(page.locator("#volume")).toContainText("8.4 MB");
  await expect(page.locator("#stage")).toHaveText(
    "送信中 ・ 8.6 MB（2/2分割）",
  );
  await expect(page.locator("#total")).toContainText("0 / 1件");
  await change(page, "cellular");
  await expect(button).toHaveText("再開");
  gate.resolve();
  await expect(button).toBeDisabled();
  await expect(page.locator("#stage")).toContainText("中断");
  await change(page, "wifi");
  await expect(button).toBeEnabled();
  expect(parts).toEqual(["0", "1"]);
  await page.locator("#transferAction").click();
  await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
    timeout: 12000,
  });
  await expect(page.locator("#volume")).toHaveText(
    "処理済み 8.6 MB / 8.6 MB 原本の送信確認済み 8.6 MB",
  );
  expect(parts).toEqual(["0", "1", "1", "finish"]);
});
test("slow upload, error and duplicate show distinct counts and keep controls visible", async ({
  page,
}) => {
  await setup(page, "wifi");
  const buffer = readFileSync(jpeg);
  const files = Array.from({ length: 55 }, (_, i) => ({
    name: `${"long".repeat(38)}${i}.jpg`,
    mimeType: "image/jpeg",
    buffer,
  }));
  await page.locator("#files").setInputFiles(files);
  const request = Promise.withResolvers<void>();
  let attempts = 0;
  await page.route("**/api/uploads", async (route) => {
    if (++attempts === 1) {
      await request.promise;
      await route.fulfill({ status: 507 });
    } else await route.continue();
  });
  const begin = page.locator("#begin");
  await begin.click();
  await expect(page.locator("#stage")).toContainText("照合中");
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(page.locator("#transfer")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#openSettings")).toBeDisabled();
  await expect(page.locator("#pick")).toBeDisabled();
  expect(
    await page.evaluate(() => document.body.scrollWidth <= innerWidth),
  ).toBe(true);
  request.resolve();
  await expect(page.locator("#stage")).toContainText("容量不足");
  await expect(page.locator("#results")).toContainText("失敗 1");
  await expect(page.locator("#total")).toContainText("0 / 55件");
  await page.locator("#showTransfer").click();
  await page.locator("#choices summary").click();
  await page.locator("#all").uncheck();
  for (const i of [0, 1])
    await page.locator("#candidates input").nth(i).check();
  const part = Promise.withResolvers<void>();
  await page.route("**/api/uploads/*/0", async (route) => {
    await part.promise;
    await route.continue();
  });
  const finish = Promise.withResolvers<void>();
  await page.route("**/api/uploads/*/finish", async (route) => {
    await finish.promise;
    await route.continue();
  });
  await begin.click();
  await expect(page.locator("#stage")).toHaveText("送信中 ・ 35 KB");
  part.resolve();
  await expect(page.locator("#stage")).toContainText("保存を確認中");
  await expect(page.locator("#total")).toContainText("0 / 2件");
  finish.resolve();
  await expect(page.locator("#results")).toHaveText(
    "新規 1 ・ 保存済み 1 ・ 失敗 0 ・ 残り 0件",
  );
  await expect(page.locator("#volume")).toHaveText(
    "処理済み 70 KB / 70 KB 原本の送信確認済み 35 KB",
  );
  expect(attempts).toBe(3);
});
function visibility(page: Page, hidden: boolean) {
  return page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}
function online(page: Page, value: boolean) {
  return page.evaluate((on) => {
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: on,
    });
    window.dispatchEvent(new Event(on ? "online" : "offline"));
  }, value);
}
async function holdReceipt(page: Page) {
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  await page.route("**/api/uploads", async (route) => {
    ready.resolve();
    await gate.promise;
    await route.fallback().catch(() => {});
  });
  await page.locator("#files").setInputFiles(jpeg);
  await page.locator("#begin").click();
  await ready.promise;
  return gate.resolve;
}
test("非表示中は写真を隠し、一覧の追加取得なしで転送を完了する", async ({
  page,
}) => {
  await setup(page);
  let lists = 0;
  const writes: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/media") lists++;
    if (r.method() !== "GET") writes.push(r.url().split("/").pop() || "");
  });
  const release = await holdReceipt(page);
  await visibility(page, true);
  await expect(
    page.locator("img,#transfer,#catalog,#candidates label"),
  ).toHaveCount(0);
  const done = page.waitForResponse("**/api/uploads/*/finish");
  release();
  expect((await done).ok()).toBe(true);
  await expect(page.locator("#current")).toBeEmpty();
  expect(lists).toBe(0);
  await visibility(page, false);
  await expect(page.locator("#stage")).toHaveText("処理完了 100%");
  await expect(page.locator("section img")).toHaveCount(4);
  expect(lists).toBe(1);
  expect(writes).toEqual(["uploads", "0", "finish"]);
});
for (const scenario of ["b", "expired", "catalog", "same"])
  test(`復帰時は次の区間の前にセッションを確認する： ${scenario}`, async ({
    page,
  }) => {
    await setup(page);
    const writes: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "PUT") writes.push(r.url().split("/").pop() || "");
    });
    const release = await holdReceipt(page);
    await visibility(page, true);
    const gate = Promise.withResolvers<void>();
    await page.route("**/api/media", async (route) => {
      await gate.promise;
      const req = route.request();
      const response = await route.fetch({
        headers: {
          ...req.headers(),
          "x-scenario":
            scenario === "b" || scenario === "expired" ? scenario : "a",
        },
      });
      const headers = response.headers();
      if (scenario === "catalog")
        headers["x-photo-catalog-id"] = "1".repeat(64);
      await route.fulfill({ response, headers });
    });
    await visibility(page, false);
    const receipt = page.waitForResponse("**/api/uploads");
    release();
    expect((await receipt).ok()).toBe(true);
    await expect(page.locator("#loadingTiles")).toBeVisible();
    expect(writes).toEqual([]);
    gate.resolve();
    if (scenario === "same") {
      await expect(page.locator("#stage")).toHaveText("処理完了 100%");
      expect(writes).toEqual(["0", "finish"]);
    } else {
      if (scenario === "expired")
        await expect(page.locator("#retry")).toBeVisible();
      else await expect(page.locator("#pick")).toBeEnabled();
      await expect(page.locator("#transfer,#candidates label")).toHaveCount(0);
      expect(writes).toEqual([]);
    }
  });
test("初期化前の非表示中の予約を新しい本人登録に反映しない", async ({
  page,
  baseURL,
}) => {
  const space = { "x-test-space": `trial-${randomUUID()}` };
  await page.setExtraHTTPHeaders(space);
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  const release = await holdReceipt(page);
  await visibility(page, true);
  const reset = await page.request.post("/api/trial-reset", {
    headers: { ...space, origin: String(baseURL), "x-photo-member": "a" },
  });
  expect(reset.status()).toBe(204);
  const receipt = page.waitForResponse("**/api/uploads");
  release();
  expect((await receipt).status()).toBe(403);
  await visibility(page, false);
  await expect(page.locator("#pick")).toBeEnabled();
  await expect(
    page.locator("#transfer,section img,#candidates label"),
  ).toHaveCount(0);
});
test("非表示中に切断したら復帰認証後に未確認区間から再開する", async ({
  page,
}) => {
  await setup(page);
  const parts: string[] = [];
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/uploads/*/*", async (route) => {
    parts.push(route.request().url().split("/").pop() || "");
    if (parts.length === 2) {
      await gate.promise;
      await route.abort().catch(() => {});
    } else await route.continue();
  });
  const buffer = Buffer.concat([
    readFileSync("tests/fixtures/dune.mp4"),
    Buffer.alloc(block),
  ]);
  await page
    .locator("#files")
    .setInputFiles({ name: "film.mp4", mimeType: "video/mp4", buffer });
  await page.locator("#begin").click();
  await expect.poll(() => parts.length, { timeout: 12000 }).toBe(2);
  await visibility(page, true);
  await online(page, false);
  gate.resolve();
  await visibility(page, false);
  await expect(page.locator("#loadingTiles")).toBeVisible();
  expect(parts).toEqual(["0", "1"]);
  await online(page, true);
  await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
    timeout: 12000,
  });
  expect(parts).toEqual(["0", "1", "1", "finish"]);
});
for (const mode of ["wifi", "manual"])
  test(`復帰時も停止を維持する： ${mode}`, async ({ page }) => {
    await setup(page, "wifi");
    if (mode === "wifi") await enableWifi(page);
    let writes = 0;
    page.on("request", (r) => {
      if (r.method() !== "GET") writes++;
    });
    const release = await holdReceipt(page);
    if (mode === "manual") await page.locator("#transferAction").click();
    await visibility(page, true);
    if (mode === "wifi") {
      await change(page, "cellular");
      await change(page, "wifi");
    }
    release();
    await visibility(page, false);
    await expect(page.locator("#transferAction")).toHaveText("再開");
    expect(writes).toBe(1);
  });

test("closing the page then reselecting sends only the unfinished suffix", async ({
  page,
  context,
}) => {
  test.setTimeout(60000);
  const space = { "x-test-space": randomUUID() };
  await context.setExtraHTTPHeaders(space);
  const video = readFileSync("tests/fixtures/dune.mp4");
  const files = [
    { name: "photo.jpg", mimeType: "image/jpeg", buffer: readFileSync(jpeg) },
    {
      name: "movie.mp4",
      mimeType: "video/mp4",
      buffer: Buffer.concat([video, Buffer.alloc(block)]),
    },
  ];
  const choose = async (p: Page) => {
    await p.goto("/");
    await expect(p.locator("#pick")).toBeEnabled();
    await p.locator("#files").setInputFiles(files);
    await p.locator("#begin").click();
  };
  // WebKit ではページを閉じると保留中のリクエストが送信されることがある。
  // 第 2 パートを確実に未保存にするため、通信処理に渡す前に止める。
  await page.addInitScript(() => {
    const send = window.fetch;
    window.fetch = (url, init) => {
      if (/\/api\/uploads\/[^/]+\/1$/.test(String(url))) {
        document.body.dataset.pendingPart = "1";
        return new Promise<Response>(() => {});
      }
      return send(url, init);
    };
  });
  await choose(page);
  await expect(page.locator("body")).toHaveAttribute("data-pending-part", "1", {
    timeout: 15000,
  });
  await expect(page.locator("#total")).toContainText("1 / 2件");
  const next = await context.newPage();
  await page.close();
  const requests: string[] = [];
  await next.addInitScript(() => {
    const send = window.fetch;
    window.fetch = (url, init) => {
      if (
        /\/api\/uploads\/[^/]+\/\d+$/.test(String(url)) &&
        init?.body instanceof Blob
      )
        document.body.dataset.originalBytes = String(
          Number(document.body.dataset.originalBytes ?? 0) + init.body.size,
        );
      return send(url, init);
    };
  });
  next.on("request", (r) => {
    if (r.method() === "GET") return;
    const path = new URL(r.url()).pathname.split("/").pop() || "";
    requests.push(path);
  });
  await choose(next);
  await expect(next.locator("#stage")).toHaveText("処理完了 100%", {
    timeout: 12000,
  });
  await expect(next.locator("#results")).toContainText("新規 1 ・ 保存済み 1");
  expect(requests).toEqual(["uploads", "uploads", "1", "finish"]);
  const bytes = Number(
    await next.locator("body").getAttribute("data-original-bytes"),
  );
  expect(bytes).toBe(video.length);
  console.log("reselected original bytes", bytes);
});

test("duplicate receipts update each page immediately without any PUT", async ({
  page,
}) => {
  await setup(page, "wifi");
  const gate = Promise.withResolvers<void>();
  let lists = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/media") lists++;
  });
  const held = Promise.withResolvers<string>();
  const writes: string[] = [];
  await page.route("**/api/uploads**", async (route) => {
    writes.push(route.request().method());
    if (writes.length === 52) {
      held.resolve(route.request().postDataJSON().title);
      await gate.promise;
    }
    await route.fulfill({ json: { complete: true, next: 1, id: "saved" } });
  });
  const buffer = readFileSync(jpeg);
  await page.locator("#files").setInputFiles(
    Array.from({ length: 52 }, (_, i) => ({
      name: `${i}.jpg`,
      mimeType: "image/jpeg",
      buffer,
    })),
  );
  expect(writes).toHaveLength(0);
  await page.locator("#begin").click();
  await expect(page.locator("#results")).toContainText("保存済み 51", {
    timeout: 12000,
  });
  // 並行処理では最後に照合した候補が一覧の末尾とは限らない。
  const waiting = await held.promise;
  const checkPage = async (start: number, end: number, pending?: string) => {
    const names = Array.from(
      { length: end - start },
      (_, i) => `${start + i}.jpg`,
    ).filter((name) => name !== pending);
    await expect(page.locator('label:has([data-saved="existing"])')).toHaveText(
      names.map((name) => `${name}保存済み`),
    );
  };
  await checkPage(0, 50, waiting);
  await page.locator("#showTransfer").click();
  await page.locator("#choices summary").click();
  await page.locator("#nextPage").click();
  await checkPage(50, 52, waiting);
  await expect(page.locator("#volume")).toContainText("送信確認済み 0 KB");
  gate.resolve();
  await expect(page.locator("#results")).toContainText("保存済み 52");
  await checkPage(50, 52);
  await page.locator("#backPage").click();
  await checkPage(0, 50);
  expect(writes).toEqual(Array(52).fill("POST"));
  await page.locator("#dismiss").click();
  await page.locator("#transferAction").click();
  await expect(page.locator("#transfer")).toBeHidden();
  expect(lists).toBe(0);
});

test("Wi-Fi opt-in is per browser and per member", async ({
  page,
  browser,
}) => {
  await setup(page, "unknown");
  const pick = async (p: Page) => {
    await p.goto("/");
    await expect(p.locator("#pick")).toBeEnabled();
    await p.locator("#files").setInputFiles(jpeg);
  };
  await enableWifi(page);
  await page.setExtraHTTPHeaders({ "x-scenario": "b" });
  await pick(page);
  await expect(page.locator("#wifi")).not.toBeChecked();
  await expect(page.locator("#begin")).toBeEnabled();
  await page.setExtraHTTPHeaders({ "x-scenario": "a" });
  await pick(page);
  await expect(page.locator("#wifi")).toBeChecked();
  await expect(page.locator("#begin")).toBeDisabled();
  const other = await browser.newPage({ baseURL: page.url() });
  try {
    await pick(other);
    await expect(other.locator("#wifi")).not.toBeChecked();
  } finally {
    await other.close();
  }
});

test("each send rechecks the connection even before a change event", async ({
  page,
}) => {
  await setup(page, "wifi");
  await page.locator("#files").setInputFiles(jpeg);
  await enableWifi(page);
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") writes.push(r.method());
  });
  await page.route("**/api/uploads", async (route) => {
    await page.evaluate(() => {
      Object.assign(
        (navigator as Navigator & { connection: EventTarget }).connection,
        { type: "unknown" },
      );
    });
    await route.continue();
  });
  await page.locator("#begin").click();
  await expect(page.locator("#stage")).toContainText("中断");
  await expect(page.locator("#begin")).toBeDisabled();
  expect(writes).toEqual(["POST"]);
});

test("mobile header opens settings without refreshing the library", async ({
  page,
}) => {
  let lists = 0;
  await page.route("**/api/media", async (route) => {
    lists++;
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "x-photo-storage": "b2" },
    });
  });
  await page.goto("/");
  const button = page.getByRole("button", { name: "設定" });
  await expect(button).toBeEnabled();
  await expect(page.locator("header button")).toHaveCount(2);
  await expect(page.locator("header small")).toBeHidden();
  await expect(page.locator("header")).not.toContainText("B2");
  await expect(page.locator("#wifi")).toBeHidden();
  await button.click();
  await expect(page.getByRole("dialog", { name: "設定" })).toBeVisible();
  await expect(page.locator("#wifi")).not.toBeChecked();
  await expect(page.locator("#settings form button")).toBeInViewport();
  await page.locator("#settings form button").click();
  await page.locator("#files").setInputFiles(jpeg);
  await expect(page.locator("#backup #wifi")).toHaveCount(0);
  await expect(page.locator("#addition")).not.toContainText("B2");
  await expect(page.locator("#begin")).toBeEnabled();
  expect(lists).toBe(1);
});

test("stored Wi-Fi setting and a restriction from another tab both block cellular uploads", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("photo-backup:wifi:a", "1"),
  );
  await setup(page, "cellular");
  await expect(page.locator("#wifi")).toBeChecked();
  await page.locator("#files").setInputFiles(jpeg);
  await expect(page.locator("#begin")).toBeDisabled();
  await page.locator("#dismiss").click();
  await page.locator("#openSettings").click();
  await page.locator("#wifi").click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "解除する" })
    .click();
  await page.locator("#settings form button").click();
  await page.locator("#pick").click();
  await expect(page.locator("#begin")).toBeEnabled();
  await page.evaluate(() =>
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "photo-backup:wifi:a",
        newValue: "1",
      }),
    ),
  );
  await expect(page.locator("#begin")).toBeDisabled();
  await expect(page.locator("#wifi")).toBeChecked();
});

test("転送中の一覧操作と完了後の反映でキューを重複させない", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 520 });
  const lists: string[] = [],
    writes: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname === "/api/media") lists.push(url.search);
    if (r.method() !== "GET") writes.push(r.method());
  });
  await setup(page, "wifi");
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/uploads/*/finish", async (route) => {
    await gate.promise;
    await route.continue();
  });
  const pick = page.waitForEvent("filechooser");
  await page.locator("#pick").click();
  await page.locator("#pickFiles").click();
  await (await pick).setFiles(
    ["night.jpg", "copy.jpg"].map((name) => ({
      name,
      mimeType: "image/jpeg",
      buffer: readFileSync(jpeg),
    })),
  );
  await page.getByRole("button", { name: "未保存分をバックアップ" }).click();
  const dock = page.locator("#transfer");
  await expect(page.locator("#addition")).toBeHidden();
  await expect(dock).toContainText("保存を確認中");
  await expect(dock).toBeInViewport({ ratio: 1 });
  await page.locator("#showTransfer").click();
  await expect(page.locator("#addition")).toBeVisible();
  await page.locator("#dismiss").click();
  const first = page.locator("[data-id=dawn]");
  await first.hover();
  await page.mouse.down();
  await expect(page.locator("#selection")).toContainText("1件選択中");
  await page.mouse.up();
  await page.locator("[data-id=forest]").tap();
  await expect(page.locator("#selection")).toContainText("2件選択中");
  await page.getByText("選択終了").click();
  expect(lists).toEqual([""]);
  await page.locator("#period").click();
  await page.locator("#calendar button").last().click();
  await expect(page.locator("#period")).toHaveText("撮影日不明");
  await expect(dock).toContainText("バックアップ中");
  await first.tap();
  await expect(page.locator("#preview")).toBeVisible();
  gate.resolve();
  await expect(dock).toContainText("新規 1 ・ 保存済み 1");
  await expect(page.locator("#preview")).toBeVisible();
  expect(writes).toEqual(["POST", "PUT", "PUT", "POST"]);
  expect(lists).toEqual(["", "?period=unknown"]);
  await page.locator("#preview form button").first().click();
  await expect(page.locator("section button")).toHaveCount(4);
  expect(lists).toEqual(["", "?period=unknown", "?period=unknown"]);
  await page.locator("#transferAction").click();
  await expect(dock).toBeHidden();
});

test("新規保存後も選択とスクロールを保ち、先頭で一度だけ自動更新する", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 520 });
  let lists = 0;
  const refresh = Promise.withResolvers<void>();
  await page.route("**/api/media", async (route) => {
    if (++lists === 2) await refresh.promise;
    const response = await route.fetch();
    const rows = await response.json();
    const sample = rows.find((item: { id: string }) => item.id === "dawn");
    await route.fulfill({
      response,
      json: [
        ...rows,
        ...Array.from({ length: 30 }, (_, i) => ({
          ...sample,
          id: `extra-${i}`,
          preview: false,
        })),
      ],
    });
  });
  await setup(page, "wifi");
  const finish = Promise.withResolvers<void>();
  await page.route("**/api/uploads/*/finish", async (route) => {
    await finish.promise;
    await route.continue();
  });
  const photos = page.locator("nav").getByText("写真", { exact: true });
  await photos.click();
  const dawn = page.locator("[data-id=dawn]");
  const image = await dawn.locator("img").elementHandle();
  await page.locator("#files").setInputFiles(jpeg);
  await page.locator("#begin").click();
  await dawn.press("Shift+Enter");
  const y = await page.evaluate(() => {
    window.scrollTo(0, 320);
    return scrollY;
  });
  expect(y).toBeGreaterThan(0);
  finish.resolve();
  await expect(page.locator("#transfer")).toContainText("新規 1");
  await expect(dawn).toHaveAttribute("aria-pressed", "true");
  expect(lists).toBe(1);
  expect(await page.evaluate(() => scrollY)).toBe(y);
  await page.getByText("選択終了").click();
  await expect(photos).toHaveAttribute("aria-pressed", "true");
  expect(lists).toBe(1);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(() => lists).toBe(2);
  await expect(dawn).toBeVisible();
  await expect(page.locator("#loadingTiles")).toHaveCount(0);
  refresh.resolve();
  await expect(page.locator("section button")).toHaveCount(34);
  await expect(photos).toHaveAttribute("aria-pressed", "true");
  expect(await image?.evaluate((el) => el.isConnected)).toBe(true);
  await page.locator("#transferAction").click();
  expect(lists).toBe(2);
});
test("転送中の削除は案内だけを表示し、確認中に画面を離れると取り消す", async ({
  page,
}) => {
  await setup(page);
  let deletes = 0;
  page.on("request", (r) => {
    if (r.method() === "DELETE") deletes++;
  });
  const release = await holdReceipt(page);
  await page.locator("[data-id=dawn]").press("Shift+Enter");
  const remove = page.locator("#selection .remove");
  const question = page.getByRole("alertdialog");
  await remove.click();
  await expect(question).toHaveAccessibleName("今は削除できません");
  await expect(question.getByRole("button")).toHaveCount(1);
  await question.getByText("閉じる").click();
  release();
  await expect(page.locator("#stage")).toHaveText("処理完了 100%");
  await remove.click();
  await expect(question.getByText("削除する")).toBeVisible();
  await visibility(page, true);
  await expect(question).toBeHidden();
  await visibility(page, false);
  await expect(page.locator("[data-id=dawn]")).toBeVisible();
  await expect(question).toBeHidden();
  expect(deletes).toBe(0);
});

for (const mode of ["通常", "拒否", "手動停止", "認証エラー"])
  test(`自動スリープ防止は前景転送中だけ：${mode}`, async ({ page }) => {
    await setup(page);
    await page.evaluate((mode) => {
      const events: string[] = [];
      Reflect.set(window, "locks", events);
      Object.defineProperty(navigator, "wakeLock", {
        value: {
          async request(type: string) {
            events.push(type);
            if (mode === "拒否")
              throw new DOMException("denied", "NotAllowedError");
            return Object.assign(new EventTarget(), {
              released: false,
              async release() {
                events.push("release");
              },
            });
          },
        },
      });
    }, mode);
    const events = () => page.evaluate(() => Reflect.get(window, "locks"));
    if (mode === "認証エラー")
      await page.route("**/api/uploads", (r) => r.fulfill({ status: 403 }));
    const release = await holdReceipt(page);
    await expect.poll(events).toEqual(["screen"]);
    const label = page.getByText("自動スリープ防止中");
    if (mode === "拒否") await expect(label).toHaveCount(0);
    else await expect(label).toHaveCount(1);
    if (mode === "通常") {
      await visibility(page, true);
      await expect.poll(events).toEqual(["screen", "release"]);
      await visibility(page, false);
      await page.locator("#showTransfer").click();
      await expect(label).toBeVisible();
    }
    if (mode === "手動停止") await page.locator("#transferAction").click();
    release();
    if (mode === "認証エラー" || mode === "手動停止")
      await expect(page.locator("#transferAction")).toHaveText("再開");
    else await expect(page.locator("#stage")).toHaveText("処理完了 100%");
    await expect
      .poll(events)
      .toEqual(
        mode === "通常"
          ? ["screen", "release", "screen", "release"]
          : mode === "拒否"
            ? ["screen"]
            : ["screen", "release"],
      );
  });
