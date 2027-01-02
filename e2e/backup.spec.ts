import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { block } from "../shared/backup";

const jpeg = readFileSync("tests/fixtures/night.jpg");
const video = readFileSync("tests/fixtures/dune.mp4");
const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

test("picker defaults, exclusion, private restore, grants and automatic duplicate skip", async ({
  page,
  request,
  baseURL,
}) => {
  const space = { "x-test-space": randomUUID() };
  await page.setExtraHTTPHeaders(space);
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.method() !== "GET") writes.push(new URL(req.url()).pathname);
  });
  await page.goto("/");
  const open = page.waitForEvent("filechooser");
  await page.locator("#pick").click();
  await page.locator("#pickFiles").click();
  await (await open).setFiles([
    "tests/fixtures/night.jpg",
    "tests/fixtures/dune.mp4",
  ]);
  await expect(page.locator("#candidates :checked")).toHaveCount(2);
  await page.locator("#choices summary").click();
  await page.getByLabel(/dune.mp4/).uncheck();
  await expect(page.locator("#total")).toContainText("1件");
  expect(writes).toEqual([]);
  await page.getByText("未保存分をバックアップ").click();
  await expect(page.locator("#total")).toHaveText("完了・保存済み 1件");
  expect(writes).toHaveLength(3);
  const id = writes[1].split("/")[3];
  const path = `/api/media/${id}`;
  const partner = { ...space, "x-scenario": "b" };
  const other = async () =>
    request.get(`${path}/download`, { headers: partner });
  expect((await other()).status()).toBe(404);
  await page.locator("#transferAction").click();
  await page.locator(`[data-id="${id}"]`).click();
  await expect(page.locator("dialog img")).toHaveJSProperty(
    "naturalWidth",
    960,
  );
  await page.getByText("相手に共有").click();
  await expect(page.locator("#share")).toHaveText("共有を解除");
  expect((await (await other()).body()).equals(jpeg)).toBe(true);
  expect(
    (
      await request.delete(`${path}/share`, {
        headers: { ...partner, "X-Photo-Member": "b", Origin: String(baseURL) },
      })
    ).status(),
  ).toBe(404);

  await page.getByText("共有を解除").click();
  await expect(page.locator("#share")).toHaveText("相手に共有");
  await page.keyboard.press("Escape");
  expect((await other()).status()).toBe(404);
  await page.locator("#files").setInputFiles({
    name: "renamed.jpg",
    mimeType: "image/jpeg",
    buffer: jpeg,
  });
  const before = writes.length;
  await page.locator("#begin").click();
  await expect(page.locator("#candidates span")).toHaveText("保存済み");
  expect(writes.slice(before)).toEqual(["/api/uploads"]);
  await page.reload();
  await expect(page.locator(`[data-id="${id}"]`)).toHaveCount(1);
});
test("a paused video resumes at the first missing part after reselection", async ({
  page,
  request,
}) => {
  const headers = { "x-test-space": randomUUID() };
  await page.setExtraHTTPHeaders(headers);
  const data = Buffer.concat([video, Buffer.alloc(block)]);
  const file = { name: "test.mp4", mimeType: "video/mp4", buffer: data };
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  const parts: number[] = [];
  let notify = () => {};
  const stalled = new Promise<void>((resolve) => {
    notify = resolve;
  });
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/uploads/*/*", async (route) => {
    const part = route.request().url().split("/").pop();
    if (part !== "finish") parts.push(Number(part));
    if (parts.length === 2 && part === "1") {
      notify();
      await wait;
      await route.abort().catch(() => {});
      return;
    }
    await route.continue();
  });
  await page.locator("#files").setInputFiles(file);
  await page.locator("#begin").click();
  await stalled;
  await page.locator("#transferAction").click();
  release();
  await expect(page.locator("#begin")).toHaveText("再開");
  await page.reload();
  await expect(page.locator("#pick")).toBeEnabled();
  await page.locator("#pick").click();
  await expect(page.locator("#resumeRecord")).toContainText("0 / 1");
  await expect(page.locator("#resumeRecord")).not.toContainText("test.mp4");
  const picker = page.waitForEvent("filechooser");
  await page.locator("#pickFiles").click();
  await (await picker).setFiles(file);
  expect(parts).toEqual([0, 1]);
  const finish = page.waitForResponse((r) => r.url().endsWith("/finish"));
  await page.locator("#begin").click();
  await expect(page.locator("#total")).toHaveText("完了・保存済み 1件", {
    timeout: 12000,
  });
  const { id } = await (await finish).json();
  expect(
    await page.evaluate(() => localStorage.getItem("photo-backup:resume:1")),
  ).toBeNull();
  expect(parts).toEqual([0, 1, 1]);
  expect(
    readFileSync(`.seed/${id}.mp4.trace`, "utf8").trim().split("\n"),
  ).toEqual(["create", "PUT", "PUT", "complete", "HEAD"]);
  const saved = await request.get(`/api/media/${id}/download`, { headers });
  expect((await saved.body()).equals(data)).toBe(true);
  const range = await request.get(`/api/media/${id}/original`, {
    headers: { ...headers, Range: `bytes=${block - 2}-${block + 2}` },
  });
  expect(range.status()).toBe(206);
  expect((await range.body()).equals(data.subarray(block - 2, block + 3))).toBe(
    true,
  );
});
test("reservation is owner-scoped, ordered, hash verified and idempotent", async ({
  request,
  baseURL,
}) => {
  const headers = {
    "x-test-space": randomUUID(),
    "X-Photo-Member": "a",
    Origin: String(baseURL),
  };
  const data = {
    title: "sample.jpg",
    bytes: jpeg.length,
    type: "image/jpeg",
    hashes: [digest(jpeg)],
  };
  const post = () =>
    request.post("/api/uploads", { headers, data }).then((r) => r.json());
  expect(
    (
      await request.post("/api/uploads", {
        headers: { ...headers, Origin: "null" },
        data,
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await request.post("/api/uploads", {
        headers: { ...headers, "x-scenario": "b" },
        data,
      })
    ).status(),
  ).toBe(403);
  const [one, two] = await Promise.all([post(), post()]);
  expect(one).toEqual(two);
  expect(one.complete).toBe(false);
  const object = `/api/media/${one.id}/original`;
  const path = `/api/uploads/${one.id}/`;
  const put = (suffix: string, bytes: Buffer) =>
    request
      .put(path + suffix, { headers, data: bytes })
      .then((r) => r.status());
  expect((await request.get(object, { headers })).status()).toBe(404);
  expect(await put("1", jpeg)).toBe(409);
  expect(await put("finish", jpeg)).toBe(409);
  const corrupt = Buffer.from(jpeg);
  corrupt[corrupt.length - 1] ^= 1;
  expect(await put("0", corrupt)).toBe(422);
  expect(
    (
      await request.put(`${path}0`, {
        headers: { ...headers, "x-scenario": "b", "X-Photo-Member": "b" },
        data: jpeg,
      })
    ).status(),
  ).toBe(404);
  expect(await put("0", jpeg)).toBe(200);
  expect((await post()).next).toBe(1);
  expect(await put("0", jpeg)).toBe(409);
  expect(await put("finish", Buffer.alloc(0))).toBe(200);
  expect((await post()).complete).toBe(true);
  expect(
    (await (await request.get(object, { headers })).body()).equals(jpeg),
  ).toBe(true);
  data.hashes = [digest(Buffer.alloc(jpeg.length))];
  expect((await post()).id).not.toBe(one.id);
});
test("restoring old grants requires a fresh owner decision", async ({
  request,
  baseURL,
}) => {
  const headers = { "x-test-space": randomUUID() };
  const path = "/api/media/forest";
  expect((await request.get(`${path}/thumb`, { headers })).status()).toBe(200);
  for (const epoch of ["", "after-restore"]) {
    const restored = { ...headers, "x-test-epoch": epoch };
    for (const action of ["thumb", "original", "download"])
      expect(
        (
          await request.get(`${path}/${action}`, { headers: restored })
        ).status(),
      ).toBe(404);
    const list = await (
      await request.get("/api/media", { headers: restored })
    ).json();
    expect(list.map((entry: { id: string }) => entry.id)).not.toContain(
      "forest",
    );
    const owner = {
      ...restored,
      "x-scenario": "b",
      "X-Photo-Member": "b",
      Origin: String(baseURL),
    };
    expect(
      (await request.get(`${path}/original`, { headers: owner })).status(),
    ).toBe(200);
    expect(
      (await request.put(`${path}/share`, { headers: owner })).status(),
    ).toBe(epoch ? 204 : 409);
    if (epoch)
      expect(
        (await request.get(`${path}/original`, { headers: restored })).status(),
      ).toBe(200);
  }
  // 古いデプロイで取り消し済みの共有権限が復活してはならない。
  expect((await request.get(`${path}/original`, { headers })).status()).toBe(
    404,
  );
  expect(
    (
      await request.get(`${path}/original`, {
        headers: { ...headers, "x-test-epoch": "after-restore" },
      })
    ).status(),
  ).toBe(404);
});

test("pagination and same-name originals preserve every authorized entry", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = {
    "x-test-space": randomUUID(),
    "X-Photo-Member": "a",
    Origin: String(baseURL),
  };
  const sample = readFileSync("tests/fixtures/dawn-thumb.jpg");
  for (let i = 0; i < 51; i++) {
    const bytes = Buffer.concat([sample, Buffer.from([i])]);
    const { id } = await (
      await request.post("/api/uploads", {
        headers,
        data: {
          title: "same.jpg",
          captured:
            i === 50
              ? "2020-11-01"
              : i === 49
                ? "2021-01-01"
                : "2020-12-31T23:59:59-09:00",
          type: "image/jpeg",
          bytes: bytes.length,
          hashes: [digest(bytes)],
        },
      })
    ).json();
    const path = `/api/uploads/${id}/`;
    expect(
      (await request.put(`${path}0`, { headers, data: bytes })).status(),
    ).toBe(200);
    expect(
      (
        await request.put(`${path}finish`, { headers, data: Buffer.alloc(0) })
      ).status(),
    ).toBe(200);
  }
  const first = await request.get("/api/media", { headers });
  const cursor = first.headers()["x-next"];
  expect(cursor).toBeTruthy();
  const second = await request.get("/api/media", {
    headers,
    params: { before: cursor },
  });
  const all = [...(await first.json()), ...(await second.json())];
  expect(all).toHaveLength(54);
  expect(new Set(all.map((i) => i.id)).size).toBe(54);
  expect(all.filter((i) => i.title === "same.jpg")).toHaveLength(51);
  expect(second.headers()["x-next"]).toBeUndefined();
  expect(all[0].captured).toBe("2021-01-01");
  expect(all[50].captured).toBe("2020-11-01");
  expect(
    all.slice(-3).every((row) => row.captured === undefined && row.date),
  ).toBe(true);
  const query = async (period: string, user = "a", before?: string) =>
    request.get("/api/media", {
      headers: { ...headers, "x-scenario": user },
      params: before ? { period, before } : { period },
    });
  expect((await query("2020-13")).status()).toBe(400);
  expect((await query("2021", "a", cursor)).status()).toBe(400);
  expect(await (await query("2020", "b")).json()).toEqual([]);
  expect(await (await query("unknown")).json()).toHaveLength(3);
  const invalid: Record<string, string>[] = [
    { day: "2020-02-31" },
    { day: "2020-12-31", period: "2020-11" },
    { day: "2020-12-31", item: "forest" },
    { day: "2020-11-01", before: cursor },
  ];
  for (const params of invalid)
    expect(
      (await request.get("/api/media", { headers, params })).status(),
    ).toBe(400);
  const month = await query("2020-12");
  const next = await query("2020-12", "a", month.headers()["x-next"]);
  expect([...(await month.json()), ...(await next.json())]).toEqual(
    all.slice(1, 50),
  );
  const other = await request.get("/api/media", {
    headers: { ...headers, "x-scenario": "b" },
  });
  expect(await other.json()).toHaveLength(3);
  await page.setExtraHTTPHeaders({ "x-test-space": headers["x-test-space"] });
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/");
  const calendar = page.locator("#calendar");
  await page.locator("#period").click();
  await calendar.locator("input").fill("2020");
  await calendar.getByText("2020年のすべて", { exact: true }).click();
  await expect(page.locator("#period")).toHaveText("2020年");
  const tiles = page.locator("section [data-id]");
  await expect(tiles).toHaveCount(48);
  const queries: URLSearchParams[] = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname === "/api/media") queries.push(url.searchParams);
  });
  await tiles.first().press("Shift+Enter");
  const day = page.locator('[data-date="2020-12-31"] .dayHeading button');
  await day.tap();
  await expect(page.locator("output")).toHaveText("49件選択中");
  await expect(tiles).toHaveCount(49);
  await expect(page.locator("[data-id][aria-pressed=true]")).toHaveCount(49);
  await expect(day).toHaveText("この日を解除");
  expect(queries).toHaveLength(1);
  expect(queries[0].get("day")).toBe("2020-12-31");
  expect(queries[0].get("period")).toBe("2020");
  expect(queries[0].get("before")).toBe(month.headers()["x-next"]);
  for (const hidden of [true, false])
    await page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await expect(page.locator("output")).toHaveText("49件選択中");
  await expect(day).toHaveText("この日を解除");
  expect(queries).toHaveLength(3);
  expect(queries[2].getAll("item")).toHaveLength(1);
  await day.tap();
  await expect(page.locator("#selection")).toBeHidden();
  expect(queries).toHaveLength(3);
  await page.locator("#more").click();
  await expect(page.locator("section button")).toHaveCount(50);
  // 2ページ目の選択をまとめて照合し、次ページを読んでも重複させない。
  const selected = await tiles.evaluateAll((nodes) =>
    nodes.slice(48).map((n) => n.getAttribute("data-id")),
  );
  await tiles.nth(48).press("Shift+Enter");
  await tiles.last().tap();
  await expect(page.locator("output")).toHaveText("2件選択中");
  const offset = await page.evaluate(() => window.scrollY);
  expect(offset).toBeGreaterThan(0);
  const checks: string[][] = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname === "/api/media")
      checks.push(url.searchParams.getAll("item"));
  });
  for (const hidden of [true, false])
    await page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await expect(page.locator("output")).toHaveText("2件選択中");
  expect(checks).toEqual([[], selected]);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(offset);
  await page.locator("#more").click();
  await expect(page.locator("#more")).toBeHidden();
  await expect(tiles).toHaveCount(50);
  await expect(page.locator('section button[aria-pressed="true"]')).toHaveCount(
    2,
  );
  await page.getByText("選択終了").click();
  // 2ページ目の1件を復元するために、前のページを順番に取得しない。
  const last = page.locator("section button").last();
  const id = await last.getAttribute("data-id");
  const original = `/api/media/${id}/original`;
  const firstPhoto = page.waitForResponse(
    (r) => new URL(r.url()).pathname === original,
  );
  await last.tap();
  const image = page.locator("#viewer img");
  expect((await firstPhoto).status()).toBe(200);
  await expect(image).toHaveAttribute("src", /^blob:/);
  const restored = page.waitForResponse(
    (r) => new URL(r.url()).pathname === original,
  );
  const lists: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname === "/api/media") lists.push(url.search);
  });
  for (const hidden of [true, false])
    await page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  expect((await restored).status()).toBe(204);
  await expect(image).toHaveAttribute("src", /^blob:/);
  expect(lists).toEqual(["?period=2020", `?period=2020&item=${id}`]);
  await page.keyboard.press("Escape");
  await page.locator("#period").click();
  await calendar.getByText("11月", { exact: true }).click();
  await expect(page.locator("section button")).toHaveCount(1);
  await expect(page.locator("section h2")).toHaveText("2020年11月1日");
  await page.locator("#period").click();
  await calendar.getByRole("button", { name: "撮影日不明" }).click();
  await expect(page.locator("section h2")).toHaveText("撮影日不明");
  await expect(page.locator("section button")).toHaveCount(3);
  await page.locator("[data-id=dawn]").click();
  await page.getByRole("button", { name: "詳細" }).click();
  await expect(page.locator("#metadata")).toContainText("保存日 2026-05-06");
  await expect(page.locator("#metadata")).toContainText("撮影日不明");
});

test("signed retries, ambiguous completion and abort preserve private originals", async ({
  request,
  baseURL,
}) => {
  const headers = {
    "x-test-space": randomUUID(),
    "X-Photo-Member": "a",
    Origin: String(baseURL),
  };
  const first = Buffer.alloc(block);
  video.copy(first);
  const last = Buffer.from([1, 2, 3]);
  const data = {
    title: "demo.mp4",
    type: "video/mp4",
    bytes: first.length + last.length,
    hashes: [digest(first), digest(last)],
  };
  const start = async () =>
    (await request.post("/api/uploads", { headers, data })).json();
  let { id } = await start();
  const fault = (mode: string) => writeFileSync(`.seed/${id}.mp4.fault`, mode);
  const trace = () =>
    readFileSync(`.seed/${id}.mp4.trace`, "utf8").trim().split("\n");
  const abort = (member = "a") =>
    request.delete(`/api/uploads/${id}/abort`, {
      headers: { ...headers, "x-scenario": member, "X-Photo-Member": member },
    });
  const put = (action: string, bytes: Buffer = Buffer.alloc(0)) =>
    request.put(`/api/uploads/${id}/${action}`, { headers, data: bytes });
  expect((await put("0", first)).status()).toBe(200);
  expect((await abort("b")).status()).toBe(404);
  fault("lost-DELETE");
  expect((await abort()).status()).toBe(502);
  fault("");
  expect((await abort()).status()).toBe(204);
  expect(trace()).toEqual(["create", "PUT", "DELETE", "DELETE", "HEAD"]);
  const retry = await start();
  expect(retry.id).not.toBe(id);
  id = retry.id;
  fault("lost-PUT");
  expect((await put("0", first)).status()).toBe(502);
  expect((await start()).next).toBe(0);
  fault("");
  expect((await put("0", first)).status()).toBe(200);
  expect((await put("1", last)).status()).toBe(200);
  fault("reject");
  expect((await put("finish")).status()).toBe(502);
  expect((await abort()).status()).toBe(409);
  fault("lost-complete");
  expect((await put("finish")).status()).toBe(200);
  expect(trace()).toEqual([
    "create",
    "PUT",
    "list",
    "PUT",
    "list",
    "PUT",
    "PUT",
    "complete",
    "HEAD",
    "HEAD",
    "complete",
    "HEAD",
  ]);
  expect((await abort()).status()).toBe(409);
  const restored = await request.get(`/api/media/${id}/download`, { headers });
  expect((await restored.body()).equals(Buffer.concat([first, last]))).toBe(
    true,
  );
  expect(restored.headers()["x-amz-meta-identity"]).toBeUndefined();
});

test("single PUT with lost reply requires exact HEAD before publishing", async ({
  request,
  baseURL,
}) => {
  const headers = {
    "x-test-space": randomUUID(),
    "X-Photo-Member": "a",
    Origin: String(baseURL),
  };
  const { id } = await (
    await request.post("/api/uploads", {
      headers,
      data: {
        title: "night.jpg",
        type: "image/jpeg",
        bytes: jpeg.length,
        hashes: [digest(jpeg)],
      },
    })
  ).json();
  for (const mode of ["lost-PUT", "wrong", "short", ""]) {
    writeFileSync(`.seed/${id}.jpg.fault`, mode);
    expect(
      (
        await request.put(`/api/uploads/${id}/0`, { headers, data: jpeg })
      ).status(),
    ).toBe(mode ? 502 : 200);
    expect(
      (await request.get(`/api/media/${id}/original`, { headers })).status(),
    ).toBe(404);
  }
  expect(
    readFileSync(`.seed/${id}.jpg.trace`, "utf8").trim().split("\n"),
  ).toEqual(["PUT", "HEAD", "HEAD", "HEAD"]);
});

test("reserved bytes cannot exceed the household limit across accounts", async ({
  request,
  baseURL,
}) => {
  const space = randomUUID();
  for (let i = 0; i < 7; i++) {
    const owner = i % 2 ? "b" : "a";
    const bytes = 15_000_000_000;
    const hashes = Array(Math.ceil(bytes / block)).fill(
      digest(Buffer.from([i])),
    );
    const result = await request.post("/api/uploads", {
      headers: {
        "x-test-space": space,
        "x-scenario": owner,
        "X-Photo-Member": owner,
        Origin: String(baseURL),
      },
      data: { title: "sample.mp4", type: "video/mp4", bytes, hashes },
    });
    expect(result.status()).toBe(i === 6 ? 507 : 200);
  }
});

test("選択を開かず未保存分だけを保存し、同名同サイズの別内容や相手の保存分を除外しない", async ({
  page,
  request,
  baseURL,
}) => {
  const space = { "x-test-space": `trial-${randomUUID()}` };
  await page.setViewportSize({ width: 320, height: 640 });
  await page.setExtraHTTPHeaders(space);
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") writes.push(r.method());
  });
  await page.goto("/");
  const choose = async (values: number[]) => {
    await page.locator("#pick").click();
    const picker = page.waitForEvent("filechooser");
    await page.locator("#pickFiles").click();
    await (await picker).setFiles(
      values.map((value) => ({
        name: "sample.jpg",
        mimeType: "image/jpeg",
        // JPEG コメントを1バイトだけ変え、ファイル名・サイズと画素を揃える。
        buffer: Buffer.concat([
          jpeg.subarray(0, 2),
          Buffer.from([255, 254, 0, 3, value]),
          jpeg.subarray(2),
        ]),
      })),
    );
    await expect(page.locator("#matching")).toContainText("保存済み");
    await expect(page.locator("#choices")).not.toHaveAttribute("open", "");
    await expect(page.locator("#candidates input:checked")).toHaveCount(
      values.length,
    );
  };
  const start = page.getByRole("button", { name: "未保存分をバックアップ" });
  await choose([1]);
  await page.locator("#choices summary").click();
  await page.locator("#clearFiles").click();
  await expect(page.locator("#addition")).toBeHidden();
  await choose([1, 1, 2]);
  await expect(start).toBeInViewport();
  expect(writes).toEqual([]);
  await start.click();
  await expect(page.locator("#transfer")).toContainText("新規 2 ・ 保存済み 1");
  expect(writes.splice(0).sort()).toEqual([
    "POST",
    "POST",
    "POST",
    "PUT",
    "PUT",
    "PUT",
    "PUT",
  ]);
  await expect(page.locator("section button")).toHaveCount(2);
  const id = await page
    .locator("section button")
    .first()
    .getAttribute("data-id");
  await choose([1, 2]);
  await start.click();
  await expect(page.locator("#transfer")).toContainText("新規 0 ・ 保存済み 2");
  expect(writes.splice(0)).toEqual(["POST", "POST"]);
  const headers = { ...space, Origin: String(baseURL), "X-Photo-Member": "a" };
  expect(
    (await request.put(`/api/media/${id}/share`, { headers })).status(),
  ).toBe(204);
  await page.setExtraHTTPHeaders({ ...space, "x-scenario": "b" });
  await page.reload();
  await expect(page.locator("section button")).toHaveCount(1);
  await choose([1, 2]);
  await start.click();
  await expect(page.locator("#transfer")).toContainText("新規 2 ・ 保存済み 0");
  expect(writes.sort()).toEqual(["POST", "POST", "PUT", "PUT", "PUT", "PUT"]);
});
