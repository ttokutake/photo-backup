import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import {
  BlobReader,
  BlobWriter,
  ZipWriter,
} from "@zip.js/zip.js/lib/zip-core-native.js";

async function upload(
  page: Page,
  zip: boolean,
  space: string = `trial-${randomUUID()}`,
) {
  const files = ["dawn.jpg", "dune.mp4"].map(
    (name) => `tests/fixtures/${name}`,
  );
  await page.setExtraHTTPHeaders({ "x-test-space": space });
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
  expect(readFileSync(`.seed/${id}.mp4.trace`, "utf8")).toBe("PUT\nGET\nGET\n");
  writeFileSync(fault, "");
  await retry.click();
  await playing(page);
  expect(lists).toBe(0);
  await expect(page.locator("#preview")).toHaveAttribute(
    "data-item",
    String(id),
  );
});

for (const zip of [false, true]) {
  test(`${zip ? "ZIP" : "通常追加"}直後に保管先の先頭取得だけが失敗しても再タップせず再生できる`, async ({
    page,
    browserName,
  }) => {
    const tile = await upload(page, zip);
    const id = await tile.getAttribute("data-id");
    const file = `.seed/${id}.mp4`;
    const url = `/api/media/${id}/original`;
    writeFileSync(`${file}.fault`, zip ? "once-404" : "once-503");
    const requests: string[] = [];
    const statuses: number[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (
        path === "/api/media" ||
        path.endsWith("/original") ||
        req.method() !== "GET"
      )
        requests.push(path);
    });
    page.on("response", (res) => {
      if (new URL(res.url()).pathname === url) statuses.push(res.status());
    });
    await tile.click();
    await playing(page);
    await expect(page.locator("#preview")).toHaveAttribute(
      "data-item",
      String(id),
    );
    await expect(page.getByText("もう一度再生")).toHaveCount(0);
    expect(requests.filter((path) => path !== url)).toEqual([]);
    const reads = readFileSync(`${file}.trace`, "utf8");
    expect(reads).toMatch(/^PUT\nGET\n(GET\n)+$/);
    if (browserName === "chromium") {
      expect(statuses).toEqual([307, 206]);
      expect(reads).toBe("PUT\nGET\nGET\n");
    }
  });
}

test("再取得でも認証と共有を照合し、拒否・途中区間・ダウンロードは繰り返さない", async ({
  page,
  request,
  baseURL,
}) => {
  const space = `trial-${randomUUID()}`;
  const tile = await upload(page, false, space);
  const id = await tile.getAttribute("data-id");
  const path = `/api/media/${id}/`;
  const fault = `.seed/${id}.mp4.fault`;
  const headers = { "x-test-space": space };
  const grant = {
    headers: { ...headers, "X-Photo-Member": "a", Origin: String(baseURL) },
  };
  const open = (name: string, user: string, range = "bytes=0-1") =>
    request.get(path + name, {
      headers: { ...headers, "x-scenario": user, Range: range },
      maxRedirects: 0,
    });
  writeFileSync(fault, "forbid-GET");
  expect((await open("original", "a")).status()).toBe(502);
  writeFileSync(fault, "lost-GET");
  expect((await open("download", "a")).status()).toBe(502);
  expect((await open("original", "a", "bytes=2-7")).status()).toBe(502);
  expect((await request.put(`${path}share`, grant)).status()).toBe(204);
  const first = await open("original", "b");
  expect(first.status()).toBe(307);
  expect(first.headers().location).toBe(`${path}original?retry=1`);
  expect(first.headers()["cache-control"]).toBe("private, no-store");
  writeFileSync(fault, "");
  expect((await request.delete(`${path}share`, grant)).status()).toBe(204);
  for (const [user, status] of [
    ["b", 404],
    ["expired", 401],
    ["unknown", 403],
  ] as const) {
    const res = await open("original?retry=1", user);
    expect(res.status()).toBe(status);
    expect(res.headers()["x-mock-reads"]).toBe("0");
  }
  const ok = await open("original?retry=1", "a");
  expect(ok.status()).toBe(206);
  expect(ok.headers()["content-range"]).toBe(
    `bytes 0-1/${readFileSync("tests/fixtures/dune.mp4").length}`,
  );
  expect(
    (await ok.body()).equals(
      readFileSync("tests/fixtures/dune.mp4").subarray(0, 2),
    ),
  ).toBe(true);
});

for (const action of ["閉じる", "別の項目を表示する", "アプリを隠す"]) {
  test(`動画の取得待ちに${action}と再取得しない`, async ({ page }) => {
    const tile = await upload(page, false);
    const id = await tile.getAttribute("data-id");
    const file = `.seed/${id}.mp4`;
    writeFileSync(`${file}.fault`, "hold-GET");
    await tile.click();
    await expect
      .poll(() => readFileSync(`${file}.trace`, "utf8"))
      .toBe("PUT\nGET\n");
    if (action === "閉じる") await page.keyboard.press("Escape");
    else if (action === "アプリを隠す")
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", {
          value: true,
          configurable: true,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
    else await page.locator("#prev:enabled,#next:enabled").click();
    await expect(page.locator("#viewer video")).toHaveCount(0);
    writeFileSync(`${file}.fault`, "lost-GET");
    // 保管先の失敗後、再取得の待ち時間を過ぎても元の動画には戻らない。
    await page.waitForTimeout(900);
    expect(readFileSync(`${file}.trace`, "utf8")).toBe("PUT\nGET\n");
    await expect(page.locator("#preview")).toHaveCount(
      action === "別の項目を表示する" ? 1 : 0,
    );
    if (action === "別の項目を表示する")
      await expect(page.locator("#viewer img")).toBeVisible();
  });
}

test("先頭の後に取得する動画末尾で一度だけ障害が起きても再生できる", async ({
  page,
  browserName,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": `trial-${randomUUID()}` });
  // 合成 MP4 の索引を末尾に移す。元の映像データの位置は変えない。
  const data = readFileSync("tests/fixtures/dune.mp4");
  const index = data.indexOf("moov") - 4;
  const moov = Buffer.from(
    data.subarray(index, index + data.readUInt32BE(index)),
  );
  data.write("free", index + 4);
  const padding = Buffer.alloc(12 * 1024 * 1024);
  padding.writeUInt32BE(padding.length);
  padding.write("free", 4);
  await page.goto("/");
  await page.locator("#pick").click();
  const picker = page.waitForEvent("filechooser");
  await page.locator("#pickFiles").click();
  await (await picker).setFiles({
    name: "tail.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.concat([data, padding, moov]),
  });
  await page.locator("#begin").click();
  const tile = page.getByRole("button", { name: "tail.mp4、動画" });
  await expect(tile).toBeVisible({ timeout: 15000 });
  const id = await tile.getAttribute("data-id");
  writeFileSync(`.seed/${id}.mp4.fault`, "tail-503");
  const statuses: number[] = [];
  page.on("response", (r) => {
    if (new URL(r.url()).pathname === `/api/media/${id}/original`)
      statuses.push(r.status());
  });
  await tile.click();
  await playing(page);
  if (browserName === "chromium")
    expect(statuses.slice(0, 3)).toEqual([206, 307, 206]);
});

test("動画の全範囲と部分取得を区別し、応答の不一致や権限エラーでは再送しない", async ({
  page,
  request,
}) => {
  const space = `trial-${randomUUID()}`;
  const tile = await upload(page, false, space);
  const id = await tile.getAttribute("data-id");
  const fault = `.seed/${id}.mp4.fault`;
  const path = `/api/media/${id}/original`;
  const data = readFileSync("tests/fixtures/dune.mp4");
  const get = (range: string, query = "") =>
    request.get(path + query, {
      headers: { "x-test-space": space, Range: range },
      maxRedirects: 0,
    });
  writeFileSync(fault, "ignore-range");
  const whole = await get("bytes=0-");
  expect(whole.status()).toBe(206);
  expect(whole.headers()["content-range"]).toBe(
    `bytes 0-${data.length - 1}/${data.length}`,
  );
  expect(whole.headers()["x-mock-reads"]).toBe("1");
  expect((await whole.body()).equals(data)).toBe(true);
  for (const [mode, diagnostic] of [
    ["ignore-range", "STATUS-200"],
    ["wrong", "IDENTITY"],
    ["short", "LENGTH"],
    ["no-range", "MISSING-RANGE"],
    ["wrong-range", "RANGE"],
    ["forbid-GET", "STATUS-403"],
    ["wait-503", "STATUS-503"],
  ] as const) {
    writeFileSync(fault, mode);
    const bad = await get("bytes=-128");
    expect(bad.status()).toBe(502);
    expect(bad.headers()["x-photo-read"]).toBe(`TAIL-${diagnostic}`);
    expect(bad.headers()["cache-control"]).toBe("private, no-store");
    expect(bad.headers()["x-mock-reads"]).toBe("1");
    expect((await bad.body()).length).toBe(0);
  }
  writeFileSync(fault, "wrong");
  const wrong = await get("bytes=0-");
  expect(wrong.status()).toBe(502);
  expect(wrong.headers()["x-photo-read"]).toBe("WHOLE-IDENTITY");
  writeFileSync(fault, "once-404");
  expect((await get("bytes=-128")).status()).toBe(502);
  writeFileSync(fault, "lost-GET");
  const first = await get("bytes=-128");
  expect(first.status()).toBe(307);
  expect(first.headers().location).toBe(`${path}?retry=1`);
  const last = await get("bytes=-128", "?retry=1");
  expect(last.status()).toBe(502);
  expect(last.headers()["x-photo-read"]).toBe("TAIL-STATUS-503");
  writeFileSync(fault, "");
  const ok = await get("bytes=-128", "?retry=1");
  expect(ok.status()).toBe(206);
  expect(ok.headers()["x-photo-read"]).toBeUndefined();
  expect((await ok.body()).equals(data.subarray(-128))).toBe(true);
});
