import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
  BlobReader,
  BlobWriter,
  ZipWriter,
} from "@zip.js/zip.js/lib/zip-core-native.js";

async function upload(page: Page, zip: boolean) {
  const files = ["dawn.jpg", "dune.mp4"].map(
    (name) => `tests/fixtures/${name}`,
  );
  await page.setExtraHTTPHeaders({ "x-test-space": `trial-${randomUUID()}` });
  await page.goto("/");
  await page.locator("#pick").click();
  const open = page.waitForEvent("filechooser");
  await page.locator(zip ? "#chooseZip" : "#pickFiles").click();
  const chooser = await open;
  if (zip) {
    const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
    for (const file of files)
      await writer.add(
        `Takeout/Google フォト/旅/${file.split("/").at(-1)}`,
        new BlobReader(new Blob([readFileSync(file)])),
      );
    await chooser.setFiles({
      name: "takeout-20260401T120000Z-1-001.zip",
      mimeType: "application/zip",
      buffer: Buffer.from(await (await writer.close()).arrayBuffer()),
    });
  } else await chooser.setFiles(files);
  await page.locator("#begin").click();
  await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
    timeout: 15000,
  });
  const tile = page.getByRole("button", { name: "dune.mp4、動画" });
  await expect(tile).toBeVisible();
  return tile;
}
async function playing(page: Page) {
  const video = page.locator("#viewer video");
  await expect(video).toBeVisible();
  await expect
    .poll(() =>
      video.evaluate(
        (v: HTMLVideoElement) =>
          !v.paused && v.currentTime > 0 && v.videoWidth > 0,
      ),
    )
    .toBe(true);
}

for (const zip of [false, true]) {
  test(`${zip ? "ZIP" : "通常追加"}直後、属性だけで自動再生されなくても一覧から動画が再生できる`, async ({
    page,
    browserName,
  }) => {
    const tile = await upload(page, zip);
    if (zip) await page.locator("#transferAction").click();
    // ダイアログを出す前にブラウザが自動再生を見送った場合を模擬。
    await page.evaluate(() => {
      const show = HTMLDialogElement.prototype.showModal;
      HTMLDialogElement.prototype.showModal = function () {
        const video = this.querySelector("video");
        if (video) video.autoplay = false;
        show.call(this);
      };
    });
    const paths: string[] = [];
    page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (
        path === "/api/media" ||
        path.endsWith("/original") ||
        r.method() !== "GET"
      )
        paths.push(path);
    });
    const id = await tile.getAttribute("data-id");
    const original = `/api/media/${id}/original`;
    // WebKit では再生できても Playwright が動画の 206 応答を観測できない場合がある。
    const result =
      browserName === "chromium"
        ? page.waitForResponse((r) => r.url().endsWith(original))
        : undefined;
    await tile.click();
    await playing(page);
    await expect(page.locator("#viewer video")).toHaveJSProperty(
      "currentSrc",
      new URL(original, page.url()).href,
    );
    const reads = readFileSync(`.seed/${id}.mp4.trace`, "utf8");
    expect(reads).toMatch(/^PUT\n(GET\n)+$/);
    expect(paths.filter((path) => path !== original)).toEqual([]);
    if (result) {
      const response = await result;
      expect(response.status()).toBe(206);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
      expect(paths).toEqual([original]);
      expect(reads).toBe("PUT\nGET\n");
    }
    await page
      .locator("#viewer video")
      .evaluate((v: HTMLVideoElement) => v.pause());
    await page.getByRole("button", { name: "詳細" }).click();
    await expect(page.locator("#viewer video")).toHaveJSProperty(
      "paused",
      true,
    );
  });
}
test("動画の取得に失敗しても同じ画面から再生し直せる", async ({ page }) => {
  const tile = await upload(page, false);
  const id = await tile.getAttribute("data-id");
  const fault = `.seed/${id}.mp4.fault`;
  let lists = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/media")) lists++;
  });
  writeFileSync(fault, "lost-GET");
  await tile.click();
  const retry = page.getByRole("button", { name: "もう一度再生" });
  await expect(retry).toBeVisible();
  writeFileSync(fault, "");
  await retry.click();
  await playing(page);
  expect(lists).toBe(0);
  await expect(page.locator("#preview")).toHaveAttribute(
    "data-item",
    String(id),
  );
});
