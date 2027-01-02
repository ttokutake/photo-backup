import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
  BlobReader,
  BlobWriter,
  ZipWriter,
} from "@zip.js/zip.js/lib/zip-core-native.js";

const folder = "Takeout/Google フォト/家族/";
const video = readFileSync("tests/fixtures/dune.mp4");
const title = "砂丘.mp4";
const meta = (timestamp: string) =>
  JSON.stringify({
    title,
    photoTakenTime: { timestamp },
    geoData: { latitude: 12.34 },
  });
async function part(number: string, entries: [string, BlobPart, number?][]) {
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  for (const [name, data, level = 0] of entries)
    await writer.add(folder + name, new BlobReader(new Blob([data])), {
      level,
    });
  return {
    name: `takeout-20260401T120000Z-1-${number}.zip`,
    mimeType: "application/zip",
    buffer: Buffer.from(await (await writer.close()).arrayBuffer()),
  };
}
async function choose(page: Page, files: Awaited<ReturnType<typeof part>>[]) {
  const picker = page.waitForEvent("filechooser");
  await page.locator("#chooseZip").click();
  await (await picker).setFiles(files);
}
async function finish(page: Page) {
  await page.getByRole("button", { name: "未保存分をバックアップ" }).click();
  await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
    timeout: 15000,
  });
  await page.locator("#transferAction").click();
}
test("別パートの撮影日のみ補完し、既知の日付と原本を保持する", async ({
  page,
  request,
}) => {
  const headers = { "x-test-space": `trial-${randomUUID()}` };
  await page.setExtraHTTPHeaders(headers);
  const calls: string[] = [];
  let chunks = 0;
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.includes("/assets/takeout-")) chunks++;
    if (path.startsWith("/api/uploads")) calls.push(r.method());
  });
  await page.goto("/");
  const first = await part("001", [[title, video]]);
  const second = (date: string) =>
    part("002", [[`${title}.supplemental-metadata.json`, meta(date), 6]]);
  await page.locator("#pick").click();
  expect(chunks).toBe(0);
  await choose(page, [first]);
  await expect(page.locator("#total")).toContainText("候補 1件");
  expect(calls).toEqual([]);
  await finish(page);
  expect(calls).toEqual(["POST", "PUT", "PUT"]);
  const list = async () =>
    (await request.get("/api/media", { headers })).json();
  const [original] = await list();
  expect(original.captured).toBeUndefined();
  const downloaded = await request.get(`/api/media/${original.id}/download`, {
    headers,
  });
  expect((await downloaded.body()).equals(video)).toBe(true);
  calls.length = 0;
  const ambiguous = await second("1714067200");
  await page.locator("#pick").click();
  await choose(page, [
    first,
    await second("1704067200"),
    { ...ambiguous, name: ambiguous.name.replace("-002", "-003") },
  ]);
  await finish(page);
  expect(await list()).toEqual([original]);
  expect(calls).toEqual(["POST"]);
  calls.length = 0;
  for (const date of ["1704067200", "1714067200"]) {
    await page.locator("#pick").click();
    await choose(page, [await second(date), first]);
    await expect(page.locator("#total")).toContainText("候補 1件");
    const receipt = page.waitForRequest((r) =>
      r.url().endsWith("/api/uploads"),
    );
    await finish(page);
    expect(Object.keys((await receipt).postDataJSON()).sort()).toEqual([
      "bytes",
      "captured",
      "hashes",
      "title",
      "type",
    ]);
    expect(await list()).toEqual([
      { ...original, captured: "2024-01-01T00:00:00Z" },
    ]);
  }
  expect(chunks).toBe(1);
  expect(calls).toEqual(["POST", "POST"]);
});
test("別出力・欠番・重複・不明な名前と破損を送信前に拒否する", async ({
  page,
}) => {
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST") posts++;
  });
  await page.goto("/");
  await page.locator("#pick").click();
  const one = await part("001", [[title, video]]);
  const two = await part("002", [[title, video]]);
  for (const files of [
    [one, one],
    [two],
    [one, { ...two, name: two.name.replace("-002", "-003") }],
    [one, { ...two, name: two.name.replace("2026", "2025") }],
    [{ ...one, name: "a.zip" }],
  ]) {
    await choose(page, files);
    await expect(page.locator("#scanning")).toContainText("連番");
    await expect(page.locator("#begin")).toBeHidden();
  }
  for (const files of [
    [one, two],
    [{ ...one, buffer: one.buffer.subarray(0, 50) }],
  ]) {
    await choose(page, files);
    await expect(page.locator("#scanning")).toContainText("確認してください");
  }
  one.buffer[one.buffer.indexOf(video) + 123] ^= 1;
  await choose(page, [one]);
  await page.locator("#begin").click();
  await expect(page.locator("#stage")).toContainText("ZIP を読み取れません");
  expect(posts).toBe(0);
});

test("ZIP の目次確認を取り消し、端末復帰後も選んだ圧縮写真だけを送る", async ({
  page,
  request,
}) => {
  const headers = { "x-test-space": `trial-${randomUUID()}` };
  await page.setExtraHTTPHeaders(headers);
  const blocked = Promise.withResolvers<void>();
  await page.route("**/assets/takeout-*.js", async (route) => {
    await blocked.promise;
    await route.continue();
  });
  let posts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST") posts++;
  });
  await page.setViewportSize({ width: 320, height: 600 });
  await page.goto("/");
  await page.locator("#pick").click();
  const photo = readFileSync("tests/fixtures/forest.jpg");
  const one = await part("001", [
    ["写真.jpg", photo, 6],
    ["写真.jpg.json", meta("1704067200")],
    ["説明.txt", "text"],
  ]);
  await choose(page, [one]);
  await expect(page.locator("#scanning")).toContainText("ZIP を確認中");
  await page.locator("#dismiss").click();
  blocked.resolve();
  await page.locator("#pick").click();
  await expect(page.locator("#begin")).toBeHidden();
  const visibility = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  const picker = page.waitForEvent("filechooser");
  await page.locator("#chooseZip").click();
  const input = await picker;
  await visibility(true);
  await input.setFiles([one]);
  await expect(page.locator("#addition")).not.toBeVisible();
  await visibility(false);
  await expect(page.locator("#total")).toContainText("候補 1件");
  await expect(page.locator("#excluded")).toContainText("対象外 1件");
  await expect(page.locator("#folder")).toBeHidden();
  await expect(page.locator("#pickFiles")).toBeHidden();
  expect(
    await page
      .locator("#addition")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
  expect(posts).toBe(0);
  await finish(page);
  expect(posts).toBe(1);
  const [item] = await (await request.get("/api/media", { headers })).json();
  expect(item.captured).toBeUndefined();
  expect(
    (
      await (
        await request.get(`/api/media/${item.id}/download`, { headers })
      ).body()
    ).equals(photo),
  ).toBe(true);
});

test("危険なパス、リンク、暗号化、過大な展開率は扱わない", async ({ page }) => {
  await page.goto("/");
  await page.locator("#pick").click();
  const one = await part("001", [["abc.jpg", "ok"]]);
  const link = Buffer.from(one.buffer);
  const dir = link.lastIndexOf(Buffer.from("504b0102", "hex"));
  link[dir + 5] = 3;
  link.writeUInt32LE(0xa1ff0000, dir + 38);
  const encrypted = Buffer.from(one.buffer);
  encrypted[dir + 8] |= 1;
  const traversal = Buffer.from(one.buffer);
  traversal.write("../", traversal.lastIndexOf("abc.jpg"));
  for (const file of [
    await part("001", [["image.jpg", Buffer.alloc(2 ** 21), 6]]),
    ...[link, traversal, encrypted].map((buffer) => ({ ...one, buffer })),
  ]) {
    await choose(page, [file]);
    await expect(page.locator("#scanning")).toContainText("確認してください");
    await expect(page.locator("#begin")).toBeHidden();
  }
});

test("大きな圧縮動画の一時領域を停止時と完了時に解放し、受領済み区間を再送しない", async ({
  page,
}) => {
  test.setTimeout(60000);
  const headers = { "x-test-space": `trial-${randomUUID()}` };
  await page.setExtraHTTPHeaders(headers);
  const large = Buffer.alloc(33 * 1024 * 1024, video.subarray(0, 24576));
  const zip = await part("001", [[title, large, 6]]);
  await page.goto("/");
  // 一部のプライベートブラウズ環境では OPFS 自体を利用できない。
  const writable = await page.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle("probe", { create: true });
      try {
        const output = await handle.createWritable();
        await output.write(new Uint8Array([42]));
        await output.close();
        return (await handle.getFile()).size === 1;
      } finally {
        await root.removeEntry("probe");
      }
    } catch {
      return false;
    }
  });
  console.log("一時領域に書き込み可能", writable);
  const temps = async () =>
    page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      let count = 0;
      for await (const name of root.keys())
        if (name.startsWith("photo-takeout-")) count++;
      return count;
    });
  let first = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/0")) first++;
  });
  await page.locator("#pick").click();
  await choose(page, [zip]);
  if (!writable) {
    await page.locator("#begin").click();
    await expect(page.locator("#stage")).toContainText(
      "展開してフォルダから追加",
    );
    expect(first).toBe(0);
    await page.reload();
    await page.locator("#pick").click();
    await choose(page, [
      await part("001", [[title, large.subarray(0, 9 * 1024 * 1024), 6]]),
    ]);
  }
  // File.slice の送信自体を傍受せず、最初の区間を受領した応答だけを保留する。
  const gate = Promise.withResolvers<void>();
  let received = false;
  await page.exposeFunction("holdReceipt", () => {
    received = true;
    return gate.promise;
  });
  await page.evaluate(() => {
    const send = window.fetch;
    window.fetch = async (url, options) => {
      const response = await send(url, options);
      if (String(url).endsWith("/0") && response.ok)
        await Reflect.get(window, "holdReceipt")();
      return response;
    };
  });
  await page.locator("#begin").click();
  await expect
    .poll(
      async () => (received ? "受領" : page.locator("#stage").textContent()),
      { timeout: 20000 },
    )
    .toBe("受領");
  if (writable) expect(await temps()).toBe(1);
  const action = page.locator("#transferAction");
  await action.click();
  gate.resolve();
  await expect(action).toHaveText("再開");
  if (writable) expect(await temps()).toBe(0);
  await action.click();
  await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
    timeout: 30000,
  });
  if (writable) expect(await temps()).toBe(0);
  expect(first).toBe(1);
});
