import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { block } from "../shared/backup";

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
  await expect(page.locator("#stage")).toContainText("100%", {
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

test("three retries per file respect Retry-After and exponential delays", async ({
  page,
}) => {
  await pick(page);
  const times: number[] = [];
  await page.route("**/api/uploads", async (route) => {
    times.push(Date.now());
    const status = [429, 408, 503, 502][times.length - 1] ?? 500;
    await route.fulfill({
      status,
      headers: status === 429 ? { "Retry-After": "2" } : {},
    });
  });
  await page.locator("#begin").click();
  await expect(page.locator("#stage")).toContainText("2秒後に再試行（1/3）");
  await expect(page.locator("#stage")).toContainText("自動再試行を停止", {
    timeout: 16000,
  });
  await expect(page.locator("#begin")).toHaveText("再開");
  expect(times).toHaveLength(4);
  for (const [i, min] of [2000, 2000, 4000].entries())
    expect(times[i + 1] - times[i]).toBeGreaterThanOrEqual(min - 100);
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
    // WebKit requires redirects to come from a real HTTP response.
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
    await page.locator("#begin").click();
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
  await page.locator("#openSettings").click();
  await page.locator("#wifi").check();
  await page.locator("#settings button").click();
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
  await run.click();
  await expect(run).toHaveText("再開");
  await run.click();
  await expect(page.locator("#stage")).toContainText("再試行（1/3）");
  await switchNetwork();
  await expect(run).toBeDisabled();
  await expect(page.locator("#stage")).toContainText("中断");
  await switchNetwork();
  await expect(run).toBeEnabled();
  await page.waitForTimeout(1250);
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
  await expect(page.locator("#stage")).toContainText("100%", {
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
  await expect(page.locator("#begin")).toHaveText("再開", { timeout: 10000 });
  expect(writes).toEqual(["uploads", "0", "finish", "uploads"]);
});
