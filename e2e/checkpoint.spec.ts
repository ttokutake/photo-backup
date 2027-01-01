import {
  createCipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { block } from "../shared/backup";

const day = 86_400_000;
const key = "photo-backup:resume:1";
async function select(page: Page) {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  await page.locator("#files").setInputFiles("tests/fixtures/night.jpg");
}
for (const change of ["本人", "目録", "世代", "期限", "ログアウト"]) {
  test(`再読み込み後の復元記録を破棄：${change}`, async ({ page }) => {
    const now = Date.now();
    if (change === "期限") await page.clock.setFixedTime(now);
    await select(page);
    await page.route("**/api/uploads/*/0", (route) =>
      route.fulfill({ status: 422 }),
    );
    await page.locator("#begin").click();
    await expect(page.locator("#transferAction")).toHaveText("再開");
    const record = () => page.evaluate((key) => localStorage.getItem(key), key);
    const value = await record();
    expect(value).toBeTruthy();
    expect(value?.length).toBeLessThan(1024);
    expect(value).not.toContain("night.jpg");
    if (change === "期限") await page.clock.setFixedTime(now + day - 1);
    await page.route("**/api/media", async (route) => {
      if (change === "ログアウト") return route.fulfill({ status: 401 });
      const response = await route.fetch();
      const headers = response.headers();
      if (change === "本人") headers["x-photo-member"] = "b";
      if (change === "目録") headers["x-photo-catalog-id"] = "2".repeat(64);
      if (change === "世代") headers["x-photo-generation"] = randomUUID();
      await route.fulfill({ response, headers });
    });
    await page.reload();
    if (change === "期限") {
      await page.locator("#pick").click();
      await expect(page.locator("#resumeRecord")).toContainText("0 / 1");
      await expect(
        page.getByRole("button", { name: "記録を消す" }),
      ).toHaveCount(0);
      expect(await record()).toBe(value);
      await page.locator("#dismiss").click();
      const calls: string[] = [];
      page.on("request", (r) => {
        if (r.url().includes("/api/")) calls.push(r.method());
      });
      await page.clock.setFixedTime(now + day);
      await page.locator("#pick").click();
      await expect.poll(record).toBeNull();
      expect(calls).toEqual([]);
    }
    await expect.poll(record).toBeNull();
    await expect(page.locator("#resumeRecord")).toHaveCount(0);
  });
}
test("端末に記録できなくても保存できる", async ({ page }) => {
  await select(page);
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  await page.locator("#begin").click();
  await expect(page.locator("#stage")).toHaveText("処理完了 100%");
});
test("手動停止は画面復帰で解除せず、再開時は完了済みの写真と受領済みの区間を再送しない", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  await page.locator("#files").setInputFiles([
    {
      name: "night.jpg",
      mimeType: "image/jpeg",
      buffer: readFileSync("tests/fixtures/night.jpg"),
    },
    {
      name: "film.mp4",
      mimeType: "video/mp4",
      buffer: Buffer.concat([
        readFileSync("tests/fixtures/dune.mp4"),
        Buffer.alloc(block),
      ]),
    },
  ]);
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") writes.push(r.url().split("/").pop() ?? "");
  });
  const gate = Promise.withResolvers<void>();
  await page.route(
    "**/api/uploads/*/1",
    async (route) => {
      await gate.promise;
      await route.abort().catch(() => {});
    },
    { times: 1 },
  );
  await page.locator("#begin").click();
  const before = ["uploads", "0", "finish", "uploads", "0", "1"];
  await expect.poll(() => writes, { timeout: 15000 }).toEqual(before);
  await page.locator("#transferAction").click();
  gate.resolve();
  await expect(page.locator("#transferAction")).toHaveText("再開");
  for (const hidden of [true, false])
    await page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await expect(page.locator("#transferAction")).toHaveText("再開");
  expect(writes).toEqual(before);
  await page.locator("#transferAction").click();
  await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
    timeout: 12000,
  });
  expect(writes).toEqual([...before, "uploads", "1", "finish"]);
});

test("旧記録は件数だけ引き継ぎ、既存の名前や区間数で選択を制限しない", async ({
  page,
}) => {
  const now = Date.now();
  await page.clock.setFixedTime(now);
  const list = page.waitForResponse("**/api/media");
  await page.goto("/");
  const headers = (await list).headers();
  const session = [
    headers["x-photo-member"],
    headers["x-photo-catalog-id"],
    headers["x-photo-generation"],
  ].join(":");
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    createHash("sha256").update(session).digest(),
    iv,
  );
  const record = {
    name: "old.jpg",
    bytes: 4321,
    confirmed: 4321,
    processed: 22,
    total: 870,
    digest: "0".repeat(64),
    upcoming: ["secret.jpg"],
  };
  const text = JSON.stringify({ record, until: now + 7 * day });
  const value = Buffer.concat([
    iv,
    cipher.update(text),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
  await page.evaluate(
    ([key, value]) => localStorage.setItem(key, value),
    [key, value],
  );
  await page.reload();
  await page.locator("#pick").click();
  await expect(page.locator("#resumeRecord")).toContainText("22 / 870");
  await expect(page.locator("#resumeRecord")).not.toContainText(".jpg");
  const pick = page.waitForEvent("filechooser");
  await page.locator("#pickFiles").click();
  await (await pick).setFiles("tests/fixtures/night.jpg");
  await expect(page.locator("#begin")).toBeEnabled();
  await page.clock.setFixedTime(now + day);
  await page.reload();
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), key))
    .toBeNull();
});
