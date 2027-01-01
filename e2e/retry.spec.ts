import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { block } from "../shared/backup";

const start = Date.UTC(2030, 0, 1);

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date(start - 60000) });
  await page.clock.pauseAt(new Date(start));
});

async function advanceRetry(page: Page, attempt: number, seconds: number) {
  const stage = page.locator("#stage");
  const message = `${seconds}秒後に再試行（${attempt}/3）`;
  await expect(stage).toHaveText(message, { timeout: 12000 });
  await page.clock.fastForward(seconds * 1000 - 1);
  await expect(stage).toHaveText(message);
  await page.clock.fastForward(1);
}

async function pick(page: Page) {
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  await page.locator("#files").setInputFiles("tests/fixtures/night.jpg");
}

test("lost part and finish replies are reconciled without resending any bytes", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  const buffer = Buffer.concat([
    readFileSync("tests/fixtures/dune.mp4"),
    Buffer.alloc(block),
  ]);
  await page
    .locator("#files")
    .setInputFiles({ name: "clip.mp4", mimeType: "video/mp4", buffer });
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET")
      writes.push(request.url().split("/").pop() ?? "");
  });
  await page.evaluate(() => {
    const send = window.fetch;
    window.fetch = async (url, options) => {
      const response = await send(url, options);
      if (response.ok && /\/(0|finish)$/.test(String(url))) {
        await response.arrayBuffer();
        throw new TypeError("lost response");
      }
      return response;
    };
  });
  const finish = page.waitForResponse((r) => r.url().endsWith("/finish"));
  await page.locator("#begin").click();
  await advanceRetry(page, 1, 5);
  await advanceRetry(page, 2, 15);
  await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
    timeout: 25000,
  });
  const { id } = await (await finish).json();
  expect(writes).toEqual(["uploads", "0", "uploads", "1", "finish", "uploads"]);
  expect(
    readFileSync(`.seed/${id}.mp4.trace`, "utf8").trim().split("\n"),
  ).toEqual(["create", "PUT", "PUT", "complete", "HEAD"]);
  await expect(page.locator("#results")).toContainText("新規 1 ・ 保存済み 0");
  await expect(page.locator("#volume")).toContainText("送信確認済み 8.6 MB");
});

test("three retries wait 5, 15 and 30 seconds even with shorter Retry-After", async ({
  page,
}) => {
  await pick(page);
  let calls = 0;
  await page.route("**/api/uploads", async (route) => {
    const status = [429, 408, 503, 502][calls++] ?? 500;
    await route.fulfill({ status, headers: { "Retry-After": "2" } });
  });
  await page.locator("#begin").click();
  for (const [index, seconds] of [5, 15, 30].entries()) {
    await advanceRetry(page, index + 1, seconds);
  }
  await expect(page.locator("#stage")).toContainText("自動再試行を停止");
  await page.clock.fastForward(60000);
  await expect(page.locator("#begin")).toHaveText("再開");
  expect(calls).toBe(4);
});

test("Retry-After extends waits through 60 seconds but 61 requires manual resume", async ({
  page,
}) => {
  await pick(page);
  let calls = 0;
  const waits = ["12", new Date(start + 72000).toUTCString(), "61"];
  await page.route("**/api/uploads", async (route) => {
    await route.fulfill({
      status: 429,
      headers: { "Retry-After": waits[calls++] },
    });
  });
  await page.locator("#begin").click();
  await advanceRetry(page, 1, 12);
  await advanceRetry(page, 2, 60);
  await expect(page.locator("#stage")).toContainText("自動再試行を停止");
  await page.clock.fastForward(62000);
  await expect(page.locator("#begin")).toHaveText("再開");
  expect(calls).toBe(3);
});

test("going offline cancels a pending retry even without Wi-Fi restrictions", async ({
  page,
}) => {
  await pick(page);
  let calls = 0;
  await page.route("**/api/uploads", async (route) => {
    calls++;
    await route.fulfill({ status: 503 });
  });
  const run = page.locator("#begin");
  const connect = (online: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(navigator, "onLine", { configurable: true, value });
      window.dispatchEvent(new Event(value ? "online" : "offline"));
    }, online);
  await run.click();
  await expect(page.locator("#stage")).toContainText("再試行（1/3）");
  await connect(false);
  await expect(run).toBeDisabled();
  await expect(page.locator("#connection")).toContainText("オフライン");
  await expect(page.locator("#stage")).toContainText("中断");
  await connect(true);
  await expect(run).toBeEnabled();
  await page.clock.fastForward(60000);
  await expect(run).toHaveText("再開");
  expect(calls).toBe(1);
});

test("permanent errors, login redirects and long waits require manual action", async ({
  page,
}) => {
  await pick(page);
  let calls = 0;
  const followed: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/login")
      followed.push(request.method());
  });
  const statuses = [401, 403, 404, 409, 422, 507, 501, 302, 429];
  await page.route("**/api/uploads", async (route) => {
    const status = statuses[calls++] ?? 400;
    const headers: Record<string, string> = {};
    // WebKit では実際の HTTP 応答でリダイレクトする必要がある。
    if (status === 302) {
      await route.continue({
        headers: {
          ...route.request().headers(),
          "x-scenario": "login-redirect",
        },
      });
      return;
    }
    if (status === 429) headers["Retry-After"] = "120";
    await route.fulfill({ status, headers });
  });
  for (let i = 0; i < statuses.length; i++) {
    await page.locator(i ? "#transferAction" : "#begin").click();
    await expect(page.locator("#begin")).toHaveText("再開");
    await expect(page.locator("#results")).toContainText("失敗 1");
    expect(calls).toBe(i + 1);
  }
  expect(followed).toEqual([]);
});
test("pause and Wi-Fi loss cancel scheduled retry without automatic restart", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const connection = Object.assign(new EventTarget(), { type: "wifi" });
    Object.defineProperty(navigator, "connection", { value: connection });
    window.addEventListener("switch-network", () => {
      connection.type = connection.type === "wifi" ? "unknown" : "wifi";
      connection.dispatchEvent(new Event("change"));
    });
  });
  await pick(page);
  await page.locator("#dismiss").click();
  await page.locator("#openSettings").click();
  await page.locator("#wifi").check();
  await page.locator("#settings form button").click();
  await page.locator("#pick").click();
  let calls = 0;
  await page.route("**/api/uploads", async (route) => {
    calls++;
    await route.fulfill({ status: 500 });
  });
  const run = page.locator("#begin");
  const switchNetwork = () =>
    page.evaluate(() => {
      window.dispatchEvent(new Event("switch-network"));
    });
  await run.click();
  await expect(page.locator("#stage")).toContainText("再試行（1/3）");
  await page.locator("#transferAction").click();
  await expect(run).toHaveText("再開");
  await page.locator("#transferAction").click();
  await expect(page.locator("#stage")).toContainText("再試行（1/3）");
  await switchNetwork();
  await expect(run).toBeDisabled();
  await expect(page.locator("#stage")).toContainText("中断");
  await switchNetwork();
  await expect(run).toBeEnabled();
  await page.clock.fastForward(60000);
  await expect(run).toHaveText("再開");
  expect(calls).toBe(2);
});

test("an uncommitted upload retries only after a matching receipt", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await pick(page);
  const writes: string[] = [];
  await page.route("**/api/uploads**", async (route) => {
    writes.push(route.request().url().split("/").pop() ?? "");
    if (writes.length === 2) await route.fulfill({ status: 504 });
    else await route.continue();
  });
  await page.locator("#begin").click();
  await advanceRetry(page, 1, 5);
  await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
    timeout: 10000,
  });
  expect(writes).toEqual(["uploads", "0", "uploads", "0", "finish"]);
  await expect(page.locator("#volume")).toContainText("送信確認済み 35 KB");
});

test("a regressed receipt never authorizes an automatic resend", async ({
  page,
}) => {
  await pick(page);
  const writes: string[] = [];
  await page.route("**/api/uploads**", async (route) => {
    const action = route.request().url().split("/").pop();
    writes.push(action ?? "");
    if (action === "finish") await route.fulfill({ status: 502 });
    else
      await route.fulfill({
        json: { id: "original", next: action === "0" ? 1 : 0, complete: false },
      });
  });
  await page.locator("#begin").click();
  await advanceRetry(page, 1, 5);
  await expect(page.locator("#begin")).toHaveText("再開", { timeout: 10000 });
  expect(writes).toEqual(["uploads", "0", "finish", "uploads"]);
});

for (const status of [503, 403, 200, 0])
  test(`非表示中の応答 ${status} と復帰後の再開上限`, async ({ page }) => {
    await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
    await pick(page);
    await page.evaluate((status) => {
      const writes: string[] = [];
      Reflect.set(window, "writes", writes);
      const send = window.fetch;
      window.fetch = async (url, options) => {
        if (!String(url).startsWith("/api/uploads")) return send(url, options);
        writes.push(String(url).split("/").pop() ?? "");
        if (writes.length === 2) {
          const result = await send(url, options);
          await result.arrayBuffer();
          Object.defineProperty(document, "hidden", {
            configurable: true,
            value: true,
          });
          document.dispatchEvent(new Event("visibilitychange"));
          if (status === 0) throw new TypeError("lost");
          return new Response("?", {
            status,
            headers: { "Retry-After": "10" },
          });
        }
        if (status === 503 && writes.length > 2)
          return new Response(null, { status });
        return send(url, options);
      };
    }, status);
    const writes = () => page.evaluate(() => Reflect.get(window, "writes"));
    await page.locator("#begin").click();
    await expect.poll(() => page.evaluate(() => document.hidden)).toBe(true);
    await page.clock.fastForward(status === 503 ? 9000 : 60000);
    expect(await writes()).toEqual(["uploads", "0"]);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: false,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    if (status === 503) {
      await expect(page.locator("#stage")).toContainText("10秒後");
      expect(await writes()).toEqual(["uploads", "0"]);
      await page.clock.fastForward(1000);
    }
    if (status === 0)
      await expect(page.locator("#stage")).toHaveText("処理完了 100%");
    else await expect(page.locator("#transferAction")).toHaveText("再開");
    await page.clock.fastForward(60000);
    expect(await writes()).toEqual([
      "uploads",
      "0",
      ...(status === 0
        ? ["uploads", "finish"]
        : status === 503
          ? ["uploads"]
          : []),
    ]);
  });

test("並行中の429は該当写真だけ待ち、もう一方の確定分は送らない", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": `trial-${randomUUID()}` });
  await page.goto("/");
  await page.locator("#pick").click();
  const open = page.waitForEvent("filechooser");
  await page.locator("#pickFiles").click();
  await (await open).setFiles([
    "tests/fixtures/night.jpg",
    "tests/fixtures/dawn.jpg",
  ]);
  await expect(page.locator("#total")).toContainText("候補 2件");
  let parts = 0,
    checks = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/uploads")) checks++;
  });
  await page.route("**/api/uploads/*/0", async (route) => {
    if (++parts === 1)
      return route.fulfill({ status: 429, headers: { "Retry-After": "12" } });
    await route.continue();
  });
  await page.locator("#begin").click();
  await expect(page.locator("#results")).toContainText("新規 1");
  await advanceRetry(page, 1, 12);
  await expect(page.locator("#stage")).toHaveText("処理完了 100%");
  expect([checks, parts]).toEqual([3, 3]);
});
