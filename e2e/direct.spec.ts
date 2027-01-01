import { randomUUID } from "node:crypto";
import { readFileSync, truncateSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { block } from "../shared/backup";

// 直接送信の試験用クライアント。本番ページには組み込まない。
function install(mode: string) {
  const send = window.fetch;
  const events: string[] = [];
  const stats = { events, relay: 0, direct: 0 };
  Reflect.set(window, "stats", stats);
  window.fetch = async (input, init) => {
    const path = String(input);
    if (!path.startsWith("/api/uploads")) return send(input, init);
    const part = path.split("/").pop() ?? "";
    const body = init?.body;
    if (!(body instanceof Blob) || !/^\d+$/.test(part)) {
      events.push(part);
      return send(input, init);
    }
    if (part === "0" || mode === "relay") {
      events.push("worker");
      stats.relay += body.size;
      return send(input, init);
    }
    const control = async (action: string) => {
      events.push(action);
      return send(`${path}?direct=${action}`, { ...init, body: null });
    };
    const grant = await control("grant");
    if (!grant.ok) return grant;
    const ticket = await grant.clone().json();
    if (!ticket.url) return grant;
    const url = new URL(ticket.url);
    if (url.hostname !== "127.0.0.1" || url.protocol !== "http:")
      throw Error("scope");
    const put = (target: URL, bytes: Blob) =>
      send(target, {
        method: "PUT",
        body: bytes,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers: {
          "x-amz-checksum-sha256": ticket.sum,
          ...(mode === "cors" ? { "x-deny": "1" } : {}),
        },
        signal: init?.signal,
      });
    if (mode === "invalid") {
      const modified = new URL(url);
      modified.searchParams.set("partNumber", "4");
      const expired = new URL((await (await control("expired")).json()).url);
      for (const [target, data] of [
        [modified, body],
        [expired, body],
        [url, body.slice(1)],
        [url, new Blob([new Uint8Array(body.size).fill(4)])],
      ] as const)
        events.push(String((await put(target, data)).status));
      return control("ack");
    }
    events.push("put");
    stats.direct += body.size;
    try {
      const response = await put(url, body);
      if (!response.ok) return response;
      if (!response.headers.get("ETag"))
        return new Response(null, { status: 422 });
      if (mode === "direct")
        Reflect.set(
          window,
          "replay",
          async () => (await put(url, body)).status,
        );
      if (mode === "pause" || mode === "reload") {
        events.push("waiting");
        await new Promise<void>((_, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          ),
        );
      }
      if (mode === "lost") throw new TypeError("lost");
    } catch (error) {
      if (init?.signal?.aborted) throw error;
    }
    return control("ack");
  };
}
const video = readFileSync("tests/fixtures/dune.mp4");
for (const mode of [
  "relay",
  "direct",
  "invalid",
  "lost",
  "cors",
  "pause",
  "reload",
]) {
  test(`隔離した分割送信の照合：${mode}`, async ({
    page,
    request,
    baseURL,
  }) => {
    test.setTimeout(60000);
    const space = { "x-test-space": `direct-${randomUUID()}` };
    await page.setExtraHTTPHeaders(space);
    await page.addInitScript(install, mode);
    await page.goto("/");
    await expect(page.locator("#pick")).toBeEnabled();
    const data = Buffer.concat([
      video,
      Buffer.alloc(
        (mode === "direct" || mode === "relay" ? 2 * block : block + 1024) -
          video.length,
      ),
    ]);
    const select = () =>
      page.locator("#files").setInputFiles({
        name: "sample.mp4",
        mimeType: "video/mp4",
        buffer: data,
      });
    await select();
    const started = Date.now();
    const receipt = page.waitForResponse("**/api/uploads");
    await page.locator("#begin").click();
    const { id } = await (await receipt).json();
    if (mode === "pause" || mode === "reload") {
      await expect
        .poll(() =>
          page.evaluate(() => Reflect.get(window, "stats").events.at(-1)),
        )
        .toBe("waiting");
      await page.locator("#transferAction").click();
      await expect(page.locator("#transferAction")).toHaveText("再開");
      if (mode === "pause") await page.locator("#transferAction").click();
      else {
        await page.reload();
        await expect(page.locator("#pick")).toBeEnabled();
        await select();
        await page.locator("#begin").click();
      }
    }
    const failure = mode === "invalid" || mode === "cors";
    if (failure)
      await expect(page.locator("#transferAction")).toHaveText("再開", {
        timeout: 20000,
      });
    else
      await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
        timeout: 20000,
      });
    const stats = await page.evaluate(() => Reflect.get(window, "stats"));
    console.log(mode, stats.relay, stats.direct, Date.now() - started);
    expect(stats.relay).toBe(
      mode === "relay" ? data.length : mode === "reload" ? 0 : block,
    );
    const operations = readFileSync(`.seed/${id}.mp4.trace`, "utf8")
      .trim()
      .split("\n");
    expect(operations).toEqual([
      "create",
      "PUT",
      ...(mode === "relay"
        ? ["PUT"]
        : mode === "invalid"
          ? ["list", "list"]
          : failure
            ? ["list"]
            : ["direct", "list"]),
      ...(failure ? [] : ["complete", "HEAD"]),
    ]);
    if (mode === "direct")
      expect(await page.evaluate(() => Reflect.get(window, "replay")())).toBe(
        404,
      );
    if (mode === "invalid") {
      expect(stats.events).toEqual([
        "uploads",
        "worker",
        "grant",
        "expired",
        "403",
        "403",
        "403",
        "400",
        "ack",
      ]);
      const other = await request.get("/api/media", {
        headers: { ...space, "x-scenario": "b" },
      });
      const partner = await request.put(`/api/uploads/${id}/1?direct=grant`, {
        headers: {
          ...space,
          "x-scenario": "b",
          "X-Photo-Member": "b",
          "X-Photo-Generation": other.headers()["x-photo-generation"],
          Origin: String(baseURL),
        },
      });
      expect(partner.status()).toBe(404);
    } else if (mode === "pause" || mode === "reload") {
      expect(stats.events).toEqual([
        ...(mode === "pause"
          ? ["uploads", "worker", "grant", "put", "waiting"]
          : []),
        "uploads",
        "grant",
        "finish",
      ]);
    } else if (mode !== "relay" && !failure) {
      expect(stats.events).toEqual([
        "uploads",
        "worker",
        "grant",
        "put",
        "ack",
        "finish",
      ]);
      expect(stats.direct).toBe(data.length - block);
    }
    const saved = await request.get(`/api/media/${id}/download`, {
      headers: space,
    });
    if (failure) expect(saved.status()).toBe(404);
    else expect((await saved.body()).equals(data)).toBe(true);
  });
}
test("小さな写真は従来経路のまま、再選択は照合だけ", async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-test-space": `direct-${randomUUID()}` });
  await page.addInitScript(install, "direct");
  for (const events of [["uploads", "worker", "finish"], ["uploads"]]) {
    await page.goto("/");
    await expect(page.locator("#pick")).toBeEnabled();
    await page.locator("#files").setInputFiles("tests/fixtures/night.jpg");
    await page.locator("#begin").click();
    await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
      timeout: 15000,
    });
    expect(
      await page.evaluate(() => Reflect.get(window, "stats").events),
    ).toEqual(events);
  }
});

// 合成ファイルをパスで指定し、Playwright のバッファ転送上限を避ける。
for (const [mode, mib] of [
  ["direct", 1],
  ["relay", 100],
  ["direct", 100],
] as const)
  test(`端末のアップロード通信を事前確認込みで数える：${mode} ${mib} MiB`, async ({
    page,
  }, info) => {
    test.setTimeout(90000);
    const size = mib * 1024 * 1024;
    const path = info.outputPath("volume.mp4");
    writeFileSync(path, video);
    truncateSync(path, size);
    await page.setExtraHTTPHeaders({
      "x-test-space": `direct-${randomUUID()}`,
    });
    await page.addInitScript(install, mode);
    await page.goto("/");
    await expect(page.locator("#pick")).toBeEnabled();
    await page.locator("#files").setInputFiles(path);
    const counter = ".seed/direct-methods";
    writeFileSync(counter, "");
    let app = 0;
    page.on("request", (req) => {
      if (new URL(req.url()).pathname.startsWith("/api/uploads")) app++;
    });
    const started = Date.now();
    await page.locator("#begin").click();
    await expect(page.locator("#stage")).toHaveText("処理完了 100%", {
      timeout: 60000,
    });
    const elapsed = Date.now() - started;
    const stats = await page.evaluate(() => Reflect.get(window, "stats"));
    const methods = readFileSync(counter, "utf8").split("\n");
    const puts = methods.filter((m) => m === "PUT").length;
    const options = methods.filter((m) => m === "OPTIONS").length;
    const n = Math.ceil(size / block);
    const parts = mode === "relay" ? 0 : n - 1;
    console.log(
      "計測",
      mode,
      mib,
      app,
      puts,
      options,
      app + puts + options,
      stats.relay,
      elapsed,
    );
    expect(app).toBe(n + 2 + parts);
    expect(puts).toBe(parts);
    expect(options).toBeLessThanOrEqual(parts);
    expect(options).toBeGreaterThanOrEqual(parts ? 1 : 0);
    expect(stats.relay).toBe(parts ? block : size);
    expect(stats.relay + stats.direct).toBe(size);
  });
