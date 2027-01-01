import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import { photoLimit } from "../shared/media";

const jpeg = readFileSync("tests/fixtures/dawn.jpg");
async function open(page: Page, id: string) {
  await page.locator(`[data-id="${id}"]`).tap();
  const img = page.locator("#viewer img");
  await expect
    .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(0);
  return img.getAttribute("src");
}
async function close(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.locator("#preview")).toHaveCount(0);
}

test("写真の再表示は権限照合のみ。閉じたURLは解放し、失敗時の再利用を防ぐ", async ({
  page,
}) => {
  const space = { "x-test-space": randomUUID() };
  await page.setExtraHTTPHeaders(space);
  await page.addInitScript(() => {
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url) => {
      document.documentElement.dataset.revoked = url;
      revoke(url);
    };
  });
  const reads: number[] = [];
  const statuses: number[] = [];
  page.on("response", (r) => {
    if (r.url().endsWith("/original")) {
      reads.push(Number(r.headers()["x-mock-reads"]));
      statuses.push(r.status());
    }
  });
  await page.goto("/");
  const url = await open(page, "dawn");
  await close(page);
  expect(await page.locator("html").getAttribute("data-revoked")).toBe(url);
  await open(page, "dawn");
  await close(page);
  expect(statuses).toEqual([200, 204]);
  expect(reads).toEqual([1, 0]);
  await page.setExtraHTTPHeaders({ ...space, "x-scenario": "expired" });
  await page.locator("[data-id=dawn]").tap();
  await expect(page.locator("#viewer")).toContainText("読み込めません");
  await expect(page.locator("#viewer img")).toHaveCount(0);
  await close(page);
  await page.setExtraHTTPHeaders(space);
  await open(page, "dawn");
  expect(statuses).toEqual([200, 204, 401, 200]);
  await close(page);
  await page.reload();
  await open(page, "dawn");
  expect(reads).toEqual([1, 0, 0, 1, 1]);
});
test("条件付き取得でも本人・目録・世代・共有を検証し、動画・Range・ダウンロードは除外", async ({
  request,
  baseURL,
}) => {
  const space = { "x-test-space": randomUUID() };
  const list = (await request.get("/api/media", { headers: space })).headers();
  const scope = {
    ...space,
    "X-Photo-Member": "a",
    "X-Photo-Generation": list["x-photo-generation"],
    "X-Photo-Catalog-Id": list["x-photo-catalog-id"],
  };
  const path = "/api/media/forest/original";
  const first = await request.get(path, { headers: scope });
  expect(await first.body()).toEqual(readFileSync("tests/fixtures/forest.jpg"));
  const tag = first.headers().etag;
  expect(tag).toMatch(/^"[0-9a-f]{64}"$/);
  const headers = { ...scope, "X-Photo-Version": tag };
  const hit = await request.get(path, { headers });
  expect(hit.status()).toBe(204);
  expect((await hit.body()).length).toBe(0);
  expect(hit.headers()["x-mock-reads"]).toBe("0");
  for (const r of [hit, first])
    expect(r.headers()["cache-control"]).toBe("private, no-store");
  console.log(
    "photo bytes / reads",
    (await first.body()).length,
    first.headers()["x-mock-reads"],
    (await hit.body()).length,
    hit.headers()["x-mock-reads"],
  );
  for (const [name, value] of [
    ["x-scenario", "b"],
    ["x-scenario", "reassigned"],
    ["x-scenario", "anonymous"],
    ["X-Photo-Catalog-Id", "a".repeat(64)],
    ["X-Photo-Generation", randomUUID()],
  ]) {
    const denied = await request.get(path, {
      headers: { ...headers, [name]: value },
    });
    expect([401, 403]).toContain(denied.status());
    expect(denied.headers()["x-mock-reads"]).toBe("0");
  }
  for (const url of [
    "/api/media/dune/original",
    "/api/media/forest/download",
    path,
  ]) {
    const range = url === path;
    const r = await request.get(url, {
      headers: range ? { ...headers, Range: "bytes=0-4" } : headers,
    });
    expect(r.status()).toBe(range ? 206 : 200);
    expect(r.headers().etag).toBeUndefined();
    expect(r.headers()["cache-control"]).toBe("private, no-store");
  }
  expect(
    (
      await request.get(path, {
        headers: { ...headers, "X-Photo-Version": '"old"' },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await request.delete("/api/media/forest/share", {
        headers: {
          ...space,
          origin: String(baseURL),
          "x-scenario": "b",
          "X-Photo-Member": "b",
        },
      })
    ).status(),
  ).toBe(204);
  const revoked = await request.get(path, { headers });
  expect(revoked.status()).toBe(404);
  expect(revoked.headers()["x-mock-reads"]).toBe("0");
});

test("10枚と64 MiBの両方で古い順に退避し、版が変われば新しい原本を使う", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  await page.route("**/api/media", async (route) => {
    const response = await route.fetch();
    const row = (await response.json()).find(
      (m: { id: string }) => m.id === "dawn",
    );
    await route.fulfill({
      response,
      json: Array.from({ length: 14 }, (_, i) => ({
        ...row,
        id: String(i),
        preview: false,
        direct: i === 13,
      })),
    });
  });
  // 小さい合成画像で、ブラウザーが報告するバイト数だけを上限の境界にする。
  await page.addInitScript((limit) => {
    const create = URL.createObjectURL;
    URL.createObjectURL = (obj) => {
      if (obj instanceof Blob)
        document.documentElement.dataset.size = String(obj.size);
      return create(obj);
    };
    const blob = Response.prototype.blob;
    Response.prototype.blob = async function () {
      const data = await blob.call(this);
      if (/\/(11|12)\/original$/.test(this.url))
        Object.defineProperty(data, "size", { value: limit / 2 });
      return data;
    };
  }, photoLimit);
  const sent: string[] = [];
  let version = "v1";
  await page.route("**/api/media/*/original**", (route) => {
    const tag = route.request().headers()["x-photo-version"];
    sent.push(tag ?? "-");
    const headers = {
      ETag: `"${version}"`,
      "Cache-Control": "private, no-store",
      "Content-Type": "image/jpeg",
    };
    return route.fulfill(
      tag === headers.ETag
        ? { status: 204, headers }
        : {
            status: 200,
            headers,
            body:
              version === "v1"
                ? jpeg
                : readFileSync("tests/fixtures/night.jpg"),
          },
    );
  });
  await page.goto("/");
  for (const id of [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 10, 0, 1, 11, 12, 11, 0, 12, 13, 13,
  ]) {
    const url = await open(page, String(id));
    expect(url).toMatch(id === 13 ? /\/original\?view=/ : /^blob:/);
    await close(page);
  }
  expect(sent).toEqual([
    ...Array(10).fill("-"),
    '"v1"',
    "-",
    '"v1"',
    "-",
    "-",
    "-",
    '"v1"',
    "-",
    "-",
    "-",
    "-",
  ]);
  version = "v2";
  await open(page, "0");
  expect(sent.at(-1)).toBe('"v1"');
  const size = Number(await page.locator("html").getAttribute("data-size"));
  expect(size).toBe(readFileSync("tests/fixtures/night.jpg").length);
});
