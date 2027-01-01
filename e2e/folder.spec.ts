import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

test("フォルダを選び直しても候補は混ざらず、開始後に内容の重複を除く", async ({
  page,
  request,
  baseURL,
}, info) => {
  const folder = info.outputPath("DCIM");
  const pictures = info.outputPath("Pictures");
  mkdirSync(join(folder, "Camera", "nested"), { recursive: true });
  mkdirSync(pictures);
  copyFileSync(
    "tests/fixtures/night.jpg",
    join(folder, "Camera", "sample.jpg"),
  );
  copyFileSync(
    "tests/fixtures/dune.mp4",
    join(folder, "Camera", "nested", "video.mp4"),
  );
  copyFileSync("tests/fixtures/night.jpg", join(pictures, "copy.jpg"));
  copyFileSync("tests/fixtures/night.jpg", join(pictures, "same.jpg"));
  writeFileSync(join(folder, "empty.jpg"), "");
  writeFileSync(join(folder, "notes.txt"), "private");
  const space = { "x-test-space": randomUUID() };
  await page.setExtraHTTPHeaders(space);
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.method() !== "GET") writes.push(new URL(req.url()).pathname);
  });
  await page.goto("/");
  await page.locator("#pick").click();
  const button = page.getByRole("button", { name: "フォルダから一括追加" });
  const open = page.waitForEvent("filechooser");
  await button.click();
  const picker = await open;
  await picker.setFiles(folder);
  await expect(page.locator("#total")).toHaveText("候補 2件 ・ 269 KB");
  await expect(page.locator("#excluded")).toContainText("対象外 2件");
  await expect(page.locator("#all")).toBeChecked();
  await page.locator("#choices summary").click();
  await page.getByLabel(/nested\/video.mp4/).uncheck();
  const second = page.waitForEvent("filechooser");
  await expect(page.locator("#pickFiles")).toBeHidden();
  await page.getByRole("button", { name: "フォルダを選び直す" }).click();
  await (await second).element().dispatchEvent("cancel");
  await expect(page.locator("#total")).toContainText("1件");
  await expect(page.getByLabel(/video.mp4/)).not.toBeChecked();
  await page.locator("#files").setInputFiles("tests/fixtures/night.jpg");
  await expect(page.getByLabel(/video.mp4/)).not.toBeChecked();
  const replacement = page.waitForEvent("filechooser");
  await page.locator("#folder").click();
  await (await replacement).setFiles(pictures);
  await expect(page.locator("#candidates :checked")).toHaveCount(2);
  await expect(page.getByLabel(/video.mp4/)).toHaveCount(0);
  await expect(page.locator("#excluded")).toBeHidden();
  expect(writes).toEqual([]);
  await page.locator("#begin").click();
  await expect(page.locator("#total")).toHaveText("完了・保存済み 2件", {
    timeout: 12000,
  });
  await expect(page.locator("#candidates span").last()).toHaveText("保存済み");
  expect(writes).toHaveLength(4);
  expect(writes.filter((p) => p === "/api/uploads")).toHaveLength(2);
  const id = writes[1].split("/")[3];
  const url = `${baseURL}/api/media/${id}/original`;
  expect(
    (
      await request.get(url, { headers: { ...space, "x-scenario": "b" } })
    ).status(),
  ).toBe(404);
  await page.locator("#showTransfer").click();
  await page.locator("#clearFiles").click();
  await expect(page.locator("#backup")).toBeHidden();
  await expect(page.locator("#folder")).toBeEnabled();
  await page.locator("#directory").setInputFiles(folder);
  await expect(page.locator("#candidates :checked")).toHaveCount(2);
});
test("large selections keep a bounded page and do not open file bodies", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("#folder")).toBeEnabled();
  const measure = await page.evaluate(async () => {
    const input = document.querySelector<HTMLInputElement>("#directory");
    if (!input) throw Error();
    const data = new DataTransfer();
    const bytes = new Blob(["x".repeat(1024)]);
    for (let i = 0; i < 5000; i++)
      data.items.add(new File([bytes], `${i}.jpg`, { type: "image/jpeg" }));
    input.files = data.files;
    let reads = 0;
    for (const method of ["slice", "arrayBuffer", "stream", "text"] as const) {
      Object.defineProperty(Blob.prototype, method, {
        value() {
          reads++;
          throw Error("Unexpected read");
        },
      });
    }
    const start = performance.now();
    input.dispatchEvent(new Event("change"));
    const early = document.querySelector("#scanning")?.textContent;
    while (!document.querySelector("#candidates label"))
      await new Promise((resolve) => setTimeout(resolve, 10));
    const rows = document.querySelectorAll("#candidates label").length;
    const width = document.documentElement.scrollWidth;
    return {
      early,
      ms: performance.now() - start,
      rows,
      reads,
      overflow: width > innerWidth,
    };
  });
  console.log("folder selection", measure);
  expect(measure.early).toContain("0 / 5000件");
  expect(measure).toMatchObject({ rows: 50, reads: 0, overflow: false });
  await expect(page.locator("#total")).toHaveText("候補 5000件 ・ 5.1 MB");
  await page.locator("#choices summary").click();
  await page.locator("#candidates input").first().uncheck();
  await page.locator("#nextPage").click();
  await expect(page.locator("#range")).toContainText("51–100");
  await page.locator("#backPage").click();
  await expect(page.locator("#candidates input").first()).not.toBeChecked();
  await page.locator("#all").check();
  await expect(page.locator("#total")).toContainText("5000件");
  await page.locator("#all").uncheck();
  await expect(page.locator("#begin")).toBeDisabled();
});

test("empty and unsupported selections never enable backup", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("#folder")).toBeEnabled();
  await page.locator("#directory").dispatchEvent("change");
  await expect(page.locator("#excluded")).toContainText("ありません");
  await expect(page.locator("#begin")).toBeDisabled();
  await expect(page.locator("#pickFiles")).toBeHidden();
  await page.locator("#dismiss").click();
  await page.locator("#pick").click();
  await page.locator("#files").setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("ignored"),
  });
  await expect(page.locator("#folder")).toBeHidden();
  await expect(page.locator("#excluded")).toContainText("対象外 1件");
  await expect(page.locator("#begin")).toBeDisabled();
  await page.locator("#dismiss").click();
  await expect(page.locator("#candidates label")).toHaveCount(0);
});

test("unsupported directory picker leaves the regular picker available", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(HTMLInputElement.prototype, "webkitdirectory");
  });
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  await page.locator("#pick").click();
  await expect(page.locator("#folder")).toBeHidden();
  await page.locator("#files").setInputFiles("tests/fixtures/night.jpg");
  await expect(page.locator("#all")).toBeChecked();
});

test("returning from a picker keeps exclusions only for the same authenticated member", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("#pick")).toBeEnabled();
  await page.locator("#files").setInputFiles("tests/fixtures/night.jpg");
  await page.locator("#choices summary").click();
  await page.locator("#all").uncheck();
  for (const user of ["a", "b"]) {
    const opening = page.waitForEvent("filechooser");
    await page.locator("#pickFiles").click();
    const chooser = await opening;
    await page.setExtraHTTPHeaders({ "x-scenario": user });
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await expect(page.locator("#pick")).toBeEnabled();
    if (user === "a") await chooser.element().dispatchEvent("cancel");
    else await chooser.setFiles("tests/fixtures/night.jpg");
    await expect(page.locator("#candidates label")).toHaveCount(
      user === "a" ? 1 : 0,
    );
    if (user === "a") await expect(page.locator("#begin")).toBeDisabled();
  }
});

test("Takeout companion supplies only the capture time and never changes original bytes", async ({
  page,
  request,
}, info) => {
  const folder = info.outputPath("Takeout");
  mkdirSync(folder);
  const file = "tests/fixtures/night.jpg";
  const name = "photo.jpg";
  copyFileSync(file, join(folder, name));
  writeFileSync(
    join(folder, `${name}.supplemental-metadata.json`),
    JSON.stringify({
      title: name,
      geoData: { latitude: 12.34 },
      description: "private",
      photoTakenTime: { timestamp: "1704067200" },
    }),
  );
  const headers = { "x-test-space": `trial-${randomUUID()}` };
  await page.setExtraHTTPHeaders(headers);
  const posts: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST") posts.push(r.postData() ?? "");
  });
  await page.goto("/");
  await page.locator("#pick").click();
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#folder").click();
  await (await chooser).setFiles(folder);
  await expect(page.locator("#total")).toContainText("1件");
  expect(posts).toEqual([]);
  await page.locator("#begin").click();
  await expect(page.locator("#stage")).toHaveText("処理完了 100%");
  expect(posts).toHaveLength(1);
  const data = JSON.parse(posts[0]);
  expect(Object.keys(data).sort()).toEqual([
    "bytes",
    "captured",
    "hashes",
    "title",
    "type",
  ]);
  expect(data.captured).toBe("2024-01-01T00:00:00Z");
  await page.locator("#transferAction").click();
  await expect(page.locator("section h2")).toHaveText("2024年1月1日");
  const id = await page.locator("section button").getAttribute("data-id");
  const saved = await request.get(`/api/media/${id}/download`, { headers });
  expect((await saved.body()).equals(readFileSync(file))).toBe(true);
  await page.locator("#files").setInputFiles(file);
  await page.locator("#begin").click();
  await expect(page.locator("#results")).toContainText("保存済み 1");
  await page.reload();
  await expect(page.locator("section h2")).toHaveText("2024年1月1日");
});

for (const timing of ["非表示中", "認証待ち", "認証後"]) {
  test(`フォルダを一度選ぶだけで候補に進む（${timing}）`, async ({ page }) => {
    await page.goto("/");
    await page.locator("#pick").click();
    let opens = 0;
    const requests: string[] = [];
    page.on("filechooser", () => opens++);
    page.on("request", (r) => {
      const path = new URL(r.url()).pathname;
      if (
        r.method() !== "GET" ||
        path === "/api/media" ||
        path.endsWith("/original")
      )
        requests.push(`${r.method()} ${path}`);
    });
    const release = Promise.withResolvers<void>();
    await page.route("**/api/media", async (route) => {
      await release.promise;
      await route.continue();
    });
    const visibility = (hidden: boolean) =>
      page.evaluate((value) => {
        Object.defineProperty(document, "hidden", {
          value,
          configurable: true,
        });
        document.dispatchEvent(new Event("visibilitychange"));
      }, hidden);
    const opening = page.waitForEvent("filechooser");
    await page.locator("#folder").click();
    const input = (await opening).element();
    const select = () =>
      input.evaluate((node, when) => {
        const data = new DataTransfer();
        for (const name of ["a.jpg", "b.jpg"])
          data.items.add(new File(["x"], name, { type: "image/jpeg" }));
        if (!(node instanceof HTMLInputElement)) throw Error();
        node.files = data.files;
        if (when !== "非表示中") node.dispatchEvent(new Event("input"));
      }, timing);
    await visibility(true);
    if (timing === "非表示中") await select();
    const checking = page.waitForRequest("**/api/media");
    await visibility(false);
    await checking;
    if (timing === "認証待ち") await select();
    await expect(page.locator("#addition")).toBeHidden();
    release.resolve();
    await expect(page.locator("#addition")).toBeVisible();
    if (timing === "認証後") {
      await expect(page.locator("#folder")).toBeHidden();
      await select();
    }
    await expect(page.locator("#total")).toContainText("候補 2件");
    await input.dispatchEvent("change");
    await expect(page.locator("#candidates :checked")).toHaveCount(2);
    await expect(page.locator("#excluded")).toBeHidden();
    await expect(page.locator("#begin")).toBeEnabled();
    expect(opens).toBe(1);
    expect(requests).toEqual(["GET /api/media"]);
  });
}

for (const reason of ["世代変更", "認証拒否", "本人変更", "キャンセル"]) {
  test(`復帰時にフォルダ選択を破棄する（${reason}）`, async ({
    page,
  }, info) => {
    const dir = info.outputPath("DCIM");
    mkdirSync(dir);
    copyFileSync("tests/fixtures/night.jpg", join(dir, "photo.jpg"));
    await page.goto("/");
    await page.locator("#pick").click();
    const open = page.waitForEvent("filechooser");
    await page.locator("#folder").click();
    const chooser = await open;
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        value: true,
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    if (reason === "本人変更")
      await page.setExtraHTTPHeaders({ "x-scenario": "b" });
    else if (reason === "キャンセル")
      await chooser.element().dispatchEvent("cancel");
    else {
      await chooser.setFiles(dir);
      await page.route("**/api/media", async (route) => {
        if (reason === "認証拒否") return route.fulfill({ status: 403 });
        const response = await route.fetch();
        await route.fulfill({
          response,
          headers: {
            ...response.headers(),
            "x-photo-generation": randomUUID(),
          },
        });
      });
    }
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        value: false,
        configurable: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    if (reason === "認証拒否")
      await expect(page.locator("#retry")).toBeVisible();
    else await expect(page.locator("#pick")).toBeEnabled();
    if (reason === "本人変更") await chooser.setFiles(dir);
    if (reason === "キャンセル")
      await expect(page.locator("#folder")).toBeVisible();
    else await expect(page.locator("#addition")).toBeHidden();
    await expect(page.locator("#candidates label")).toHaveCount(0);
    await expect(page.locator("#begin")).toBeDisabled();
  });
}

test("個別選択では別経路を隠し、取消と閉じ直しで選択を維持する", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator("#pick").click();
  const calls: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/")) calls.push(r.method());
  });
  const pick = async (name: string) => {
    const opened = page.waitForEvent("filechooser");
    await page.getByRole("button", { name }).click();
    return opened;
  };
  await (await pick("写真・動画を選ぶ")).setFiles("tests/fixtures/night.jpg");
  await expect(page.locator("#folder")).toBeHidden();
  await (await pick("写真・動画を選び直す")).element().dispatchEvent("cancel");
  await page.locator("#dismiss").click();
  await page.locator("#pick").click();
  await expect(page.locator("#folder")).toBeHidden();
  await expect(page.getByLabel(/night.jpg/)).toBeChecked();
  await (await pick("写真・動画を選び直す")).setFiles({
    name: "x.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("x"),
  });
  await expect(page.locator("#scanning")).toContainText("元の選択");
  await expect(page.getByLabel(/night.jpg/)).toBeChecked();
  await (await pick("写真・動画を選び直す")).setFiles(
    "tests/fixtures/dune.mp4",
  );
  await expect(page.locator("#candidates label")).toHaveCount(1);
  await expect(page.getByLabel(/dune.mp4/)).toBeChecked();
  await page.locator("#choices summary").click();
  await page.locator("#clearFiles").click();
  await page.locator("#pick").click();
  await expect(page.locator("#folder")).toBeVisible();
  await expect(page.locator("#pickFiles")).toBeVisible();
  expect(calls).toEqual([]);
});
