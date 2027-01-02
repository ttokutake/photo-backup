import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

for (const mode of ["正常", "初回エラー", "タイムアウト", "連続失敗", "停止"]) {
  test(`動画サムネイル（${mode}）で原本の送信は一度だけ`, async ({
    page,
    request,
    browserName,
  }) => {
    const headers = { "x-test-space": `trial-${randomUUID()}` };
    await page.setExtraHTTPHeaders(headers);
    const frozen = mode === "タイムアウト" || mode === "停止";
    if (frozen) {
      const now = Date.UTC(2030, 0, 1);
      await page.clock.install({ time: now - 60000 });
      await page.clock.pauseAt(now);
    }
    await page.goto("/");
    await expect(page.locator("#pick")).toBeEnabled();
    await page.evaluate(
      ({ mode, browserName }) => {
        let attempts = 0;
        const active = new Set<string>();
        const revoke = URL.revokeObjectURL;
        URL.revokeObjectURL = (url) => {
          active.delete(url);
          revoke(url);
        };
        const setSrc = Object.getOwnPropertyDescriptor(
          HTMLMediaElement.prototype,
          "src",
        )?.set;
        Object.defineProperty(HTMLVideoElement.prototype, "src", {
          set(this: HTMLVideoElement, url: string) {
            attempts++;
            if (active.size) throw Error("前の動画が未解放");
            active.add(url);
            document.body.dataset.attempts = String(attempts);
            if (
              mode === "連続失敗" ||
              (attempts === 1 && mode === "初回エラー")
            ) {
              this.dispatchEvent(new Event("error"));
            } else if (attempts > 1 || mode === "正常") {
              // Chromium は合成 MP4 をデコード。WebKit は OS のコーデックに依存しないようフレームを模擬する。
              if (browserName === "chromium") setSrc?.call(this, url);
              else {
                Object.defineProperties(this, {
                  videoWidth: { value: 300 },
                  videoHeight: { value: 200 },
                });
                CanvasRenderingContext2D.prototype.drawImage = function () {
                  this.fillRect(0, 0, 300, 200);
                };
                this.dispatchEvent(new Event("loadeddata"));
              }
            }
          },
        });
        Object.defineProperty(document.body, "pendingVideos", {
          get: () => active.size,
        });
      },
      { mode, browserName },
    );
    const writes: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/uploads"))
        writes.push(r.url().split("/").at(-1) ?? "");
    });
    await page.locator("#pick").click();
    const picker = page.waitForEvent("filechooser");
    await page.locator("#pickFiles").click();
    await (await picker).setFiles("tests/fixtures/dune.mp4");
    const finish = page.waitForResponse((r) => r.url().endsWith("/finish"));
    await page.locator("#begin").click();
    const body = page.locator("body");
    if (frozen) {
      await expect(body).toHaveAttribute("data-attempts", "1");
      if (mode === "停止") {
        await page.locator("#transferAction").click();
        await expect(page.locator("#transferAction")).toHaveText("再開");
        await expect(body).toHaveJSProperty("pendingVideos", 0);
        await page.clock.fastForward(10000);
        expect(writes).toEqual(["uploads", "0"]);
        await page.locator("#transferAction").click();
      } else {
        await page.clock.fastForward(5000);
        await expect(body).toHaveJSProperty("pendingVideos", 0);
        await page.clock.fastForward(299);
        await expect(body).toHaveAttribute("data-attempts", "1");
        await page.clock.fastForward(1);
      }
    }
    await expect(page.locator("#results")).toContainText(
      "新規 1 ・ 保存済み 0 ・ 失敗 0",
    );
    await expect(body).toHaveAttribute(
      "data-attempts",
      mode === "正常" ? "1" : "2",
    );
    await expect(body).toHaveJSProperty("pendingVideos", 0);
    expect(writes).toEqual(
      mode === "停止"
        ? ["uploads", "0", "uploads", "finish"]
        : ["uploads", "0", "finish"],
    );
    const { id } = await (await finish).json();
    const path = `/api/media/${id}`;
    const thumb = await request.get(`${path}/thumb`, { headers });
    expect(thumb.status()).toBe(mode === "連続失敗" ? 404 : 200);
    const saved = await request.get(`${path}/download`, { headers });
    expect(
      (await saved.body()).equals(readFileSync("tests/fixtures/dune.mp4")),
    ).toBe(true);
  });
}
