import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { type APIRequestContext, expect, test } from "@playwright/test";

async function forestGrant(
  request: APIRequestContext,
  origin: string | undefined,
  enabled: boolean,
) {
  const response = await request.fetch("/api/media/forest/share", {
    method: enabled ? "PUT" : "DELETE",
    headers: {
      "x-scenario": "b",
      "X-Photo-Member": "b",
      Origin: String(origin),
    },
  });
  expect(response.status()).toBe(204);
}
test.beforeEach(async ({ request, baseURL }) => {
  await forestGrant(request, baseURL, true);
});
test("all routes enforce identity and current grants", async ({
  request,
  baseURL,
}) => {
  for (const path of [
    "/",
    "/api/media",
    "/api/media/forest/thumb",
    "/api/media/forest/original",
    "/api/media/forest/download",
  ]) {
    const allowed = await request.get(path);
    expect(allowed.status()).toBe(200);
    expect(allowed.headers()["cache-control"]).toBe(
      path === "/" || path.endsWith("/thumb")
        ? "private, no-cache, must-revalidate"
        : "private, no-store",
    );
    for (const [scenario, status] of [
      ["anonymous", 401],
      ["expired", 401],
      ["unknown", 403],
    ] as const) {
      const response = await request.get(path, {
        headers: { "x-scenario": scenario },
      });
      expect(response.status()).toBe(status);
      expect(response.headers()["cache-control"]).toBe("private, no-store");
      expect(response.headers()["x-mock-reads"]).toBe("0");
    }
  }
  await forestGrant(request, baseURL, false);
  for (const path of ["thumb", "original", "download"]) {
    const url = `/api/media/forest/${path}`;

    const revoked = await request.get(url, {
      headers: { Range: "bytes=0-3" },
    });
    expect(revoked.status()).toBe(404);
    expect(revoked.headers()["cache-control"]).toBe("private, no-store");
    expect(revoked.headers()["x-mock-reads"]).toBe("0");
    expect((await request.get(`/api/media/night/${path}`)).status()).toBe(404);
  }
  const other = await request.get("/api/media", {
    headers: { "x-scenario": "b" },
  });
  expect((await other.json()).map((item: { id: string }) => item.id)).toEqual([
    "dune",
    "forest",
    "night",
  ]);
  for (const path of [
    "/api/media/bad%2Fid/thumb",
    "/api/media/unknown/original",
    "/.seed/night.jpg",
    "/tests/fixtures/night.jpg",
  ])
    expect((await request.get(path)).status()).toBe(404);
  expect((await request.post("/api/media")).status()).toBe(405);
});
test("exact original and single range", async ({ request }) => {
  const data = readFileSync("tests/fixtures/dune.mp4");
  const url = "/api/media/dune/original";
  const start = performance.now();
  const part = await request.get(url, {
    headers: { Range: "bytes=1024-66559" },
  });
  expect(part.status()).toBe(206);
  expect(part.headers()["cache-control"]).toBe("private, no-store");
  expect(part.headers()["content-range"]).toBe(
    `bytes 1024-66559/${data.length}`,
  );
  expect((await part.body()).equals(data.subarray(1024, 66560))).toBe(true);
  console.log(
    "64 KiB",
    performance.now() - start,
    "ms",
    part.headers()["x-mock-reads"],
    "reads",
  );
  const invalid = await request.get(url, {
    headers: { Range: "bytes=999999-" },
  });
  expect(invalid.status()).toBe(416);
  expect(invalid.headers()["cache-control"]).toBe("private, no-store");
  expect(invalid.headers()["content-range"]).toBe(`bytes */${data.length}`);
  expect(invalid.headers()["x-mock-reads"]).toBe("0");
  for (const path of [url, "/api/media/dune/download"]) {
    const full = await request.get(path);
    expect(full.status()).toBe(200);
    expect(full.headers()["cache-control"]).toBe("private, no-store");
    expect((await full.body()).equals(data)).toBe(true);
  }
});
test("mobile gallery, playback and transfer counts", async ({
  page,
  baseURL,
}) => {
  let since = performance.now();
  writeFileSync(".seed/reads", "");
  writeFileSync(".seed/shell", "");
  let requests = 0;
  const nonMedia: Promise<number>[] = [];

  page.on("response", (response) => {
    // WebKit はプレーヤー内部の資材も報告するため、自アプリの HTTP 通信だけを数える。
    const url = new URL(response.url());
    if (url.origin !== baseURL || url.protocol !== "http:") {
      console.log(
        "Browser resource",
        url.protocol,
        response.request().resourceType(),
      );
      return;
    }
    if (!url.pathname.startsWith("/api/media/")) {
      expect(response.headers()["cache-control"], url.pathname).toContain(
        url.pathname.startsWith("/api/") ||
          (!response.ok() && response.status() !== 304)
          ? "no-store"
          : "no-cache",
      );
      requests++;
      if (response.ok() && url.pathname.startsWith("/api/"))
        nonMedia.push(response.body().then((body) => body.length));
    }
  });
  async function report(label: string) {
    const nonMediaBytes = (await Promise.all(nonMedia.splice(0))).reduce(
      (sum, n) => sum + n,
      0,
    );
    const sizes = readFileSync(".seed/reads", "utf8")
      .split("\n")
      .filter(Boolean)
      .map(Number);
    const shell = readFileSync(".seed/shell", "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    writeFileSync(".seed/shell", "");
    const thumbHits = shell.filter((row) => row === "thumb304").length;
    const revalidated = shell.filter((row) => row === "304").length;
    const shellBytes = shell.reduce(
      (sum, row) =>
        sum + (row === "304" || row === "thumb304" ? 0 : Number(row)),
      0,
    );
    const reads = sizes.length;
    console.log(
      label,
      requests + reads + thumbHits,
      "requests",
      sizes.reduce((sum, n) => sum + n, nonMediaBytes + shellBytes),
      "body bytes",
      shellBytes,
      "shell bytes",
      revalidated,
      "shell 304s",
      thumbHits,
      "thumb 304s",
      reads,
      "reads",
      Math.round(performance.now() - since),
      "ms",
    );
    requests = 0;

    writeFileSync(".seed/reads", "");
    since = performance.now();
    return reads;
  }
  async function ready() {
    await expect(page.locator("section img")).toHaveCount(3);
    await expect
      .poll(() =>
        page.evaluate(() =>
          Array.from(document.images).every((img) => img.naturalWidth > 0),
        ),
      )
      .toBe(true);
  }
  await page.goto("/");
  await ready();
  expect(await report("first")).toBe(3);
  await page.screenshot({
    path: `test-results/${test.info().project.name}.png`,
  });
  await page.getByRole("button", { name: "動画", exact: true }).click();
  await expect(page.locator("section button:visible")).toHaveCount(1);
  await page.getByText("すべて").click();
  expect(await report("filters")).toBe(0);
  await page.locator("[data-id=dawn]").click();
  await expect(page.locator("dialog img")).toHaveJSProperty(
    "naturalWidth",
    960,
  );
  await report("photo");
  async function downloadOriginal(name: string) {
    const link = page.getByRole("link", { name: "ダウンロード", exact: true });
    await expect(link).toHaveText("ダウンロード");
    const save = page.waitForEvent("download");
    await link.click();
    const file = await save;
    expect(
      readFileSync(await file.path()).equals(
        readFileSync(`tests/fixtures/${name}`),
      ),
    ).toBe(true);
  }
  await downloadOriginal("dawn.jpg");
  expect(await report("download")).toBe(1);
  await page
    .locator("#preview")
    .getByRole("button", { name: "閉じる" })
    .click();
  await page.locator("[data-id=dune]").first().click();
  const video = page.locator("video");
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0);
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = 6;
  });
  await expect
    .poll(() =>
      video.evaluate((v: HTMLVideoElement) => !v.seeking && v.currentTime > 6),
    )
    .toBe(true);
  await report("play + seek");
  await downloadOriginal("dune.mp4");
  await report("video download");
  await page
    .locator("#preview")
    .getByRole("button", { name: "閉じる" })
    .click();
  await page.reload();
  await ready();
  expect(await report("reload")).toBe(0);
  await page.goto("about:blank");
  await page.goto("/");
  await ready();
  expect(await report("revisit")).toBe(0);
  await forestGrant(page.request, baseURL, false);
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(page.locator("section img")).toHaveCount(2);
  await expect(page.locator("[data-id=forest]")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(document.images).every((img) => img.naturalWidth > 0),
      ),
    )
    .toBe(true);
  await report("resume revoked");
  await page.setExtraHTTPHeaders({ "x-scenario": "expired" });
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(page.getByRole("button", { name: "再読み込み" })).toBeVisible();
  await expect(page.locator("section img")).toHaveCount(0);
  await report("resume expired");
});

const icons = {
  "icon-pets-192.png": 192,
  "icon-pets-512.png": 512,
  "icon-pets-apple-180.png": 180,
  "icon-pets-maskable-512.png": 512,
};

test("ホーム画面用のアイコンとアプリの識別情報を認証付きで取得できる", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute(
    "href",
    "/manifest.webmanifest",
  );
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
    "href",
    "/icon-pets-apple-180.png",
  );
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute(
    "href",
    "/icon-pets-192.png",
  );
  const manifest = await request.get("/manifest.webmanifest");
  expect(await manifest.json()).toMatchObject({
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    icons: [
      { src: "/icon-pets-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-pets-512.png", sizes: "512x512", type: "image/png" },
      {
        src: "/icon-pets-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  });
  for (const [name, size] of Object.entries(icons)) {
    const response = await request.get(`/${name}`);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toBe("image/png");
    expect(response.headers()["x-mock-reads"]).toBe("0");
    const bytes = await response.body();
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(bytes.readUInt32BE(16)).toBe(size);
    expect(bytes.readUInt32BE(20)).toBe(size);
  }
});

test("canonical email order and verified account pins protect both slots", async ({
  request,
}) => {
  const headers = { "x-test-space": "email-pins" };
  const get = (scenario: string, extra: Record<string, string> = {}) =>
    request.get("/api/media", {
      headers: { ...headers, "x-scenario": scenario, ...extra },
    });
  const first = await get("a");
  expect(first.headers()["x-photo-member"]).toBe("a");
  const reverse = await get("a", { "x-reverse": "yes" });
  expect(reverse.headers()["x-photo-member"]).toBe("a");
  expect(await reverse.json()).toEqual(await first.json());
  expect((await get("duplicate", { "x-reverse": "yes" })).status()).toBe(403);
  const other = await get("b", { "x-reverse": "yes" });
  expect(other.headers()["x-photo-member"]).toBe("b");
  expect((await get("b")).headers()["x-photo-member"]).toBe("b");
  for (const who of ["reassigned", "unknown", "expired", "anonymous"]) {
    const denied = await get(who, {
      "X-Owner": "a",
      "X-Subject": "1".repeat(64),
      "Cf-Access-Authenticated-User-Email": ["a", "example.invalid"].join("@"),
      "X-Photo-Member": "a",
    });
    expect([401, 403]).toContain(denied.status());
    expect(denied.headers()["x-mock-reads"]).toBe("0");
  }
});

test("embedded shell bytes, conditional GET and Range always require Access", async ({
  request,
}) => {
  const names = [
    "index.html",
    "manifest.webmanifest",
    ...Object.keys(icons),
    ...readdirSync("dist/assets").map((name) => `assets/${name}`),
  ];
  expect(names).toHaveLength(9);
  expect(
    names.filter((name) => name.startsWith("assets/takeout-")),
  ).toHaveLength(1);
  for (const name of names) {
    const url = name === "index.html" ? "/" : `/${name}`;
    const ok = await request.get(url);
    for (const scenario of ["anonymous", "expired"]) {
      const denied = await request.get(url, {
        headers: { "x-scenario": scenario },
      });
      expect(denied.status()).toBe(401);
      expect(denied.headers().etag).toBeUndefined();
    }
    expect(ok.status()).toBe(200);
    expect((await ok.body()).equals(readFileSync(`dist/${name}`))).toBe(true);
    const tag = ok.headers().etag;
    expect(tag).toMatch(/^W\/"[0-9a-f]{64}"$/);
    expect(ok.headers()["cache-control"]).toBe(
      "private, no-cache, must-revalidate",
    );
    const headers = { "If-None-Match": tag };
    const cached = await request.get(url, { headers });
    expect(cached.status()).toBe(304);
    expect((await cached.body()).length).toBe(0);
    expect(
      (
        await request.get(url, { headers: { "If-None-Match": '"older"' } })
      ).status(),
    ).toBe(200);
    expect(
      (await request.get(url, { headers: { Range: "bytes=0-1" } })).status(),
    ).toBe(416);
    for (const scenario of ["expired", "anonymous", "unknown"]) {
      const denied = await request.get(url, {
        headers: { ...headers, "x-scenario": scenario, Range: "bytes=0-1" },
      });
      expect(denied.status()).toBe(scenario === "unknown" ? 403 : 401);
      expect(denied.headers().etag).toBeUndefined();
      expect(denied.headers()["cache-control"]).toBe("private, no-store");
    }
  }
  for (const path of [
    "/index.html",
    "/assets/index.js.map",
    "/wrangler.jsonc",
    "/.seed/catalog.json",
    "/icon-pets-apple-180.png?alias=1",
    "/icon-180.png",
    "/icon-192.png",
    "/icon-512.png",
    "/bundle/worker.js",
  ]) {
    expect((await request.get(path)).status()).toBe(404);
  }
  expect((await request.post("/")).status()).toBe(405);
});

test("pagehide clears the original and gallery before the browser can snapshot them", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator("[data-id=dawn]").click();
  await expect(page.locator("#preview")).toBeVisible();
  const remaining = await page.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
    return document.querySelectorAll(
      "#viewer img, #gallery button, a[download], dialog[open]",
    ).length;
  });
  expect(remaining).toBe(0);
});

test("the add dialog preserves the gallery and its network state", async ({
  page,
}) => {
  await page.goto("/");
  await page.waitForFunction(
    () =>
      document.images.length === 3 &&
      Array.from(document.images).every((i) => i.complete),
  );
  const calls: string[] = [];
  page.on("request", (r) => calls.push(r.method()));
  const image = await page.locator("section img").first().elementHandle();
  const pick = page.locator("#pick");
  await pick.tap();
  const modal = page.locator("#addition");
  await expect(modal).toBeVisible();
  await expect(modal.getByRole("button", { name: "設定" })).toHaveCount(0);
  await expect(modal.getByText("写真・動画を選ぶ")).toBeVisible();
  await expect(page.locator("#library")).toBeVisible();
  await modal.getByText("閉じる").tap();
  await expect(modal).toBeHidden();
  await pick.click();
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
  expect(await image?.evaluate((el) => el.isConnected)).toBe(true);
  expect(calls).toEqual([]);
});
test("holding selects once, dragging and scrolling cancel, taps toggle then preview", async ({
  page,
}) => {
  await page.goto("/");
  const tile = page.locator("[data-id=dawn]");
  const other = page.locator("[data-id=forest]");
  await tile.scrollIntoViewIfNeeded();
  const rect = await tile.boundingBox();
  if (!rect) throw Error();
  const x = rect.x + 30,
    y = rect.y + 30;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 25, y);
  await page.waitForTimeout(550);
  await page.mouse.up();
  await expect(page.locator("#selection")).toBeHidden();
  await expect(page.locator("#preview")).toHaveCount(0);
  await page.mouse.down();
  await page.evaluate(() => window.dispatchEvent(new Event("scroll")));
  await page.waitForTimeout(550);
  await page.mouse.up();
  await expect(page.locator("#selection")).toBeHidden();
  await expect(page.locator("#preview")).toHaveCount(0);
  await page.mouse.down();
  await expect(tile).toHaveAttribute("aria-pressed", "true");
  await page.mouse.up();
  await expect(page.locator("output")).toHaveText("1件選択中");
  await other.tap();
  await expect(page.locator("output")).toHaveText("2件選択中");
  await other.tap();
  await tile.tap();
  await expect(page.locator("#selection")).toBeHidden();
  await tile.tap();
  await expect(page.locator("#preview")).toHaveAttribute(
    "aria-label",
    "夜明けの山",
  );
});

test("revalidation displays neutral tiles without retaining private images", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("section img")).toHaveCount(3);
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/media", async (route) => {
    await gate.promise;
    await route.fulfill({ status: 401 });
  });
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(page.locator("#loadingTiles")).toBeVisible();
  const status = page
    .getByRole("status")
    .filter({ hasText: "一覧を読み込み中" });
  await expect(status.locator(".spinner")).toBeVisible();
  await expect(page.locator("#gallery button")).toHaveCount(0);
  await expect(page.locator("img")).toHaveCount(0);
  gate.resolve();
  await expect(page.locator("#retry")).toBeVisible();
  await expect(status).toHaveCount(0);
  await expect(page.locator("#loadingTiles")).toHaveCount(0);
  await expect(page.locator("#gallery button")).toHaveCount(0);
});

test("conditional thumbnails require the same authorised viewer and a current grant", async ({
  request,
  baseURL,
}) => {
  const url = "/api/media/forest/thumb";
  const first = await request.get(url);
  const etag = first.headers().etag;
  expect(etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
  const headers = { "If-None-Match": etag };
  const hit = await request.get(url, { headers });
  expect(hit.status()).toBe(304);
  expect(hit.headers()["cache-control"]).toBe(
    "private, no-cache, must-revalidate",
  );
  expect(hit.headers()["x-mock-reads"]).toBe("0");
  expect((await hit.body()).length).toBe(0);
  for (const [name, value] of [
    ["x-scenario", "b"],
    ["x-test-space", "other-catalog"],
    ["If-None-Match", 'W/"stale"'],
  ]) {
    const miss = await request.get(url, {
      headers: { ...headers, [name]: value },
    });
    expect(miss.status()).toBe(200);
    expect(miss.headers()["x-mock-reads"]).toBe("1");
    expect(await miss.body()).toEqual(await first.body());
  }
  for (const who of ["unknown", "expired", "anonymous", "reassigned"]) {
    const denied = await request.get(url, {
      headers: { ...headers, "x-scenario": who },
    });
    expect([401, 403]).toContain(denied.status());
    expect(denied.headers()["cache-control"]).toBe("private, no-store");
    expect(denied.headers()["x-mock-reads"]).toBe("0");
  }
  const range = await request.get(url, {
    headers: { ...headers, Range: "bytes=0-3" },
  });
  expect(range.status()).toBe(206);
  expect(range.headers()["cache-control"]).toBe("private, no-store");
  expect(range.headers().etag).toBeUndefined();
  await forestGrant(request, baseURL, false);
  const revoked = await request.get(url, { headers });
  expect(revoked.status()).toBe(404);
  expect(revoked.headers()["x-mock-reads"]).toBe("0");
  expect(revoked.headers()["cache-control"]).toBe("private, no-store");
});

test("narrow gallery, desktop dialog, keyboard focus and photo gestures", async ({
  page,
}) => {
  await page.goto("/");
  const preview = page.locator("#preview");
  const pick = page.locator("#pick");
  const tile = page.locator("[data-id=dawn]");
  for (const width of [320, 390, 1152]) {
    await page.setViewportSize({ width, height: 740 });
    await expect(tile).toBeVisible();
    const box = await tile.boundingBox();
    if (!box) throw Error();
    expect(Math.abs(box.width - box.height)).toBeLessThan(1);
    if (width < 700)
      expect(Math.abs(box.width * 3 + 4 - width)).toBeLessThan(1);
    await expect(page.locator("header button").last()).toHaveId("pick");
    await pick.focus();
    await page.keyboard.press("Enter");
    const modal = page.locator("#addition");
    await expect(modal).toBeVisible();
    const sheet = await modal.boundingBox();
    if (!sheet) throw Error();
    if (width < 700)
      expect(Math.abs(sheet.y + sheet.height - 740)).toBeLessThan(2);
    else expect(sheet.width).toBeLessThan(550);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.keyboard.press("Escape");
    await expect(pick).toBeFocused();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await tile.tap();
  await expect(page.locator("#title")).toHaveCount(0);
  await page.getByRole("button", { name: "詳細" }).click();
  await expect(page.locator("#title")).toHaveText("夜明けの山");
  const swipe = async (dx: number, dy: number, fingers = 1) =>
    page.locator("#viewer > :not([hidden])").evaluate(
      (el, [x, y, count]) => {
        const start = { clientX: 180, clientY: 300 };
        el.dispatchEvent(
          Object.assign(new Event("touchstart", { bubbles: true }), {
            touches: Array(count).fill(start),
          }),
        );
        el.dispatchEvent(
          Object.assign(new Event("touchend", { bubbles: true }), {
            touches: [],
            changedTouches: [{ clientX: 180 + x, clientY: 300 + y }],
          }),
        );
      },
      [dx, dy, fingers],
    );
  await expect(page.locator("#viewer img")).toHaveAttribute("src", /^blob:/);
  await swipe(-90, 140);
  await swipe(-120, 0, 2);
  await swipe(-15, 5);
  await expect(preview).toHaveAttribute("aria-label", "夜明けの山");
  const waiting = Promise.withResolvers<void>();
  const requested = page.waitForRequest("**/api/media/forest/original");
  await page.route("**/api/media/forest/original", async (route) => {
    await waiting.promise;
    await route.continue().catch(() => {});
  });
  await swipe(-120, 5);
  await requested;
  await expect(page.locator("#viewer img")).toBeHidden();
  await expect(page.locator("#viewer [aria-busy=true]")).toBeVisible();
  await expect(preview).toHaveAttribute("aria-label", "森の朝");
  await expect(page.locator("#title")).toHaveCount(0);
  const back = page.waitForResponse("**/api/media/dawn/original");
  await swipe(120, 0);
  waiting.resolve();
  await expect(page.locator("#viewer img")).toBeVisible();
  await expect(page.locator("#viewer img")).toHaveAttribute(
    "alt",
    "夜明けの山",
  );
  const hit = await back;
  expect(hit.status()).toBe(204);
  expect(hit.headers()["x-mock-reads"]).toBe("0");
  await expect(preview).toHaveAttribute("aria-label", "夜明けの山");
  await page.keyboard.press("ArrowLeft");
  await expect(preview).toHaveAttribute("aria-label", "夕暮れの砂丘");
  await swipe(-100, 0);
  await expect(preview).toHaveAttribute("aria-label", "夕暮れの砂丘");
});

test("empty filter differs from the first backup and clearing a grant stays in view", async ({
  page,
}) => {
  const space = crypto.randomUUID();
  await page.setExtraHTTPHeaders({ "x-test-space": space });
  await page.goto("/");
  await page.locator("nav").getByText("共有中").click();
  const tile = page.locator("[data-id=dune]");
  await tile.click();
  await page.locator("#share").click();
  await expect(page.locator("#share")).toHaveText("相手に共有");
  await page.keyboard.press("Escape");
  await expect(page.locator("#selection")).toBeHidden();
  await expect(tile).toBeHidden();
  await page.locator("nav").getByText("動画").click();
  await expect(tile).toBeVisible();
  await page.setExtraHTTPHeaders({ "x-test-space": space, "x-scenario": "b" });
  await page.reload();
  await page.locator("nav").getByText("動画").click();
  await expect(page.getByText("この条件に合う項目はありません")).toBeVisible();
  await expect(page.getByText("最初の写真を追加")).toHaveCount(0);
});
