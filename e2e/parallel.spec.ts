import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

const jpeg = readFileSync("tests/fixtures/night.jpg");
function photo(value: number, bytes = jpeg.length) {
  const data = Buffer.alloc(bytes + 5);
  jpeg.copy(data, 0, 0, 2);
  data.set([255, 254, 0, 3, value], 2);
  jpeg.copy(data, 7, 2);
  return data;
}
async function select(page: Page, folder: string) {
  await page.locator("#pick").click();
  const open = page.waitForEvent("filechooser");
  await page.locator("#folder").click();
  await (await open).setFiles(folder);
  await expect(page.locator("#begin")).toBeEnabled();
}
test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ "x-test-space": `trial-${randomUUID()}` });
  await page.goto("/");
});

test("同じ内容の別名だけを待たせ、独立した3枚目を先に保存する", async ({
  page,
}, info) => {
  test.setTimeout(60000);
  const folder = info.outputPath("DCIM");
  mkdirSync(folder);
  const a = photo(1, 8000000);
  for (const name of ["a.jpg", "b.jpg"]) writeFileSync(join(folder, name), a);
  writeFileSync(join(folder, "c.jpg"), photo(2, 8000000));
  const release = Promise.withResolvers<void>();
  const ids: string[] = [];
  const posts: string[] = [];
  const statuses: number[] = [];
  page.on("response", (r) => {
    if (r.url().includes("/api/uploads")) statuses.push(r.status());
  });
  page.on("request", (request) => {
    if (request.url().endsWith("/api/uploads"))
      posts.push(request.postDataJSON().title);
    if (request.url().endsWith("/0"))
      ids.push(request.url().split("/").at(-2) as string);
  });
  // File.slice の本文はブラウザー自身に送らせ、受領後の応答だけを保留する。
  await page.exposeFunction("holdReceipt", () => release.promise);
  await page.evaluate(() => {
    const send = window.fetch;
    let hold = "";
    window.fetch = async (url, options) => {
      const response = await send(url, options);
      if (
        String(url) === "/api/uploads" &&
        JSON.parse(String(options?.body)).title !== "c.jpg"
      )
        hold = (await response.clone().json()).id;
      if (String(url) === `/api/uploads/${hold}/0`)
        await (
          window as Window &
            typeof globalThis & { holdReceipt: () => Promise<void> }
        ).holdReceipt();
      return response;
    };
  });
  await select(page, folder);
  expect(posts).toHaveLength(0);
  await page.locator("#begin").click();
  await expect(page.locator("#results")).toContainText("新規 1 ・ 保存済み 0", {
    timeout: 15000,
  });
  await expect.poll(() => ids.length).toBe(2);
  expect(new Set(ids).size).toBe(2);
  expect(posts).toHaveLength(2);
  expect(posts).toContain("c.jpg");
  release.resolve();
  await expect(page.locator("#results")).toContainText(
    "新規 2 ・ 保存済み 1 ・ 失敗 0",
  );
  expect(statuses).toEqual(Array(7).fill(200));
  for (const id of ids)
    expect(readFileSync(`.seed/${id}.jpg.trace`, "utf8")).toBe("PUT\n");
});

for (const mode of ["手動停止", "再読込", "期限切れ", "409", "507"]) {
  test(`並行中の${mode}後は受領済みの原本を再送しない`, async ({
    page,
  }, info) => {
    const folder = info.outputPath("DCIM");
    mkdirSync(folder);
    const count = mode === "手動停止" ? 3 : 2;
    for (let i = 1; i <= count; i++)
      writeFileSync(join(folder, `${i}.jpg`), photo(i));
    let parts = 0,
      checks = 0,
      finishes = 0;
    let paused = true;
    const gate = Promise.withResolvers<void>();
    page.on("request", (r) => {
      if (r.url().endsWith("/api/uploads")) checks++;
      if (r.url().endsWith("/0")) parts++;
    });
    await page.route("**/api/uploads/*/finish", async (route) => {
      if (!paused) return route.continue();
      finishes++;
      if (finishes === 2 && (mode === "409" || mode === "507"))
        return route.fulfill({ status: Number(mode) });
      await gate.promise;
      await route.abort().catch(() => {});
    });
    await select(page, folder);
    await page.locator("#begin").click();
    await expect.poll(() => finishes).toBe(count);
    const action = page.locator("#transferAction");
    const reload = mode === "再読込" || mode === "期限切れ";
    const record = () =>
      page.evaluate(() => localStorage.getItem("photo-backup:resume:1"));
    if (mode === "期限切れ") {
      await page.clock.setFixedTime(Date.now() + 86_401_000);
      await expect(action).toHaveText("一時停止");
      expect(await record()).toBeTruthy();
    }
    if (mode === "手動停止" || reload) await action.click();
    await expect(action).toHaveText("再開");
    if (mode === "507")
      await expect(page.locator("#stage")).toContainText("容量不足");
    paused = false;
    gate.resolve();
    expect([checks, parts]).toEqual([count, count]);
    if (reload) {
      await page.reload();
      await page.locator("#pick").click();
      if (mode === "期限切れ") {
        await expect.poll(record).toBeNull();
        await expect(page.locator("#resumeRecord")).toHaveCount(0);
      } else {
        await expect(page.locator("#resumeRecord")).toContainText("0 / 2");
        await expect(page.locator("#resumeRecord")).not.toContainText(".jpg");
      }
      const open = page.waitForEvent("filechooser");
      await page.locator("#folder").click();
      await (await open).setFiles(folder);
      await expect(page.locator("#total")).toContainText("候補 2件");
      expect(checks).toBe(2);
      await page.locator("#begin").click();
    } else await action.click();
    await expect(page.locator("#stage")).toHaveText("処理完了 100%");
    expect([checks, parts]).toEqual([count * 2, count]);
    await page.reload();
    writeFileSync(join(folder, "1.jpg"), photo(count + 1));
    await select(page, folder);
    await page.locator("#begin").click();
    await expect(page.locator("#results")).toContainText(
      `新規 1 ・ 保存済み ${count - 1}`,
    );
    expect([checks, parts]).toEqual([count * 3, count + 1]);
  });
}

test("世帯で同時に3件まで。同じ予約は409、4件目は429、他人の予約は404", async ({
  request,
  baseURL,
}) => {
  const space = randomUUID();
  const reserve = async (member: string, n: number) => {
    const headers = {
      "x-test-space": space,
      "x-scenario": member,
      "X-Photo-Member": member,
      Origin: String(baseURL),
    };
    const data = photo(n);
    const response = await request.post("/api/uploads", {
      headers,
      data: {
        title: "file.jpg",
        type: "image/jpeg",
        bytes: data.length,
        hashes: [createHash("sha256").update(data).digest("hex")],
      },
    });
    const { id } = await response.json();
    return {
      id,
      put: async (target = id) =>
        (
          await request.put(`/api/uploads/${target}/0`, { headers, data })
        ).status(),
    };
  };
  const a = await reserve("a", 1);
  const b = await reserve("b", 1);
  const held = [a, b, await reserve("a", 2)];
  const other = await reserve("b", 2);
  const path = (id: string) => `.seed/${id}.jpg`;
  for (const { id } of held) writeFileSync(`${path(id)}.fault`, "hold-PUT");
  const pending = Promise.all(held.map((r) => r.put()));
  try {
    await expect
      .poll(() => held.every(({ id }) => existsSync(`${path(id)}.trace`)))
      .toBe(true);
    expect(await a.put()).toBe(409);
    expect(await other.put()).toBe(429);
    expect(await b.put(a.id)).toBe(404);
  } finally {
    for (const { id } of held) writeFileSync(`${path(id)}.fault`, "");
  }
  expect(await pending).toEqual([200, 200, 200]);
  expect(await other.put()).toBe(200);
});
