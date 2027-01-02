import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

const header = "x-photo-catalog-id";
test("only authorized list responses carry the shared household object ID", async ({
  request,
}) => {
  const space = randomUUID();
  const get = (path: string, user = "a", name = space) =>
    request.get(path, {
      headers: { "x-test-space": name, "x-scenario": user },
    });
  const list = await get("/api/media");
  const id = list.headers()[header];
  expect(list.status()).toBe(200);
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(list.headers()["cache-control"]).toBe("private, no-store");
  expect(list.headers()["x-mock-reads"]).toBe("0");
  expect(await list.text()).not.toContain(id);
  expect((await get("/api/media", "b")).headers()[header]).toBe(id);
  const other = await get("/api/media", "a", randomUUID());
  expect(other.headers()[header]).toMatch(/^[0-9a-f]{64}$/);
  expect(other.headers()[header]).not.toBe(id);
  for (const [path, user, status] of [
    ["/api/media", "reassigned", 403],
    ["/api/media", "unknown", 403],
    ["/api/media", "anonymous", 401],
    ["/api/media", "expired", 401],
    ["/api/media?before=invalid", "a", 400],
    ["/api/media/dawn/thumb", "a", 200],
    ["/", "a", 200],
  ] as const) {
    const r = await get(path, user);
    expect(r.status()).toBe(status);
    expect(r.headers()[header]).toBeUndefined();
    if (status !== 200)
      expect(r.headers()["cache-control"]).toBe("private, no-store");
  }
});

test("設定には目録 ID を表示せず、試用データの初期化は残す", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  let count = 0;
  page.on("request", () => count++);
  const list = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/media",
  );
  await page.goto("/");
  const id = (await list).headers()[header];
  await page.waitForFunction(
    () =>
      document.images.length === 3 &&
      Array.from(document.images).every((i) => i.complete),
  );
  const before = count;
  await page.locator("#openSettings").click();
  await page.locator("#admin summary").click();
  await expect(
    page.getByRole("button", { name: "試用データを初期化" }),
  ).toBeVisible();
  await expect(page.locator("#settings")).not.toContainText(/目録 ID|コピー/);
  await expect(page.locator("#settings")).not.toContainText(id);
  await expect(page.locator("#settings textarea")).toHaveCount(0);
  expect(count).toBe(before);
  expect(
    await page.evaluate(
      (value) =>
        JSON.stringify(localStorage).includes(value) ||
        JSON.stringify(sessionStorage).includes(value),
      id,
    ),
  ).toBe(false);
  await page.setExtraHTTPHeaders({ "x-scenario": "expired" });
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(page.locator("#retry")).toBeVisible();
  await expect(page.locator("#openSettings")).toBeDisabled();
});

test("目録 ID や本人登録世代のない旧応答は表示せず、再試行で復帰する", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  const requests: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/api/")) requests.push(path);
  });
  for (const [name, value] of [
    [header, ""],
    [header, "invalid"],
    ["x-photo-generation", ""],
  ] as const) {
    await page.route(
      "**/api/media",
      async (route) => {
        const response = await route.fetch();
        const headers = response.headers();
        if (value) headers[name] = value;
        else delete headers[name];
        await route.fulfill({ response, headers });
      },
      { times: 1 },
    );
    await page.goto("/");
    await expect(page.locator("#retry")).toBeVisible();
    await expect(page.locator("section img")).toHaveCount(0);
    await expect(page.locator("#openSettings")).toBeDisabled();
    expect(requests.splice(0)).toEqual(["/api/media"]);
  }
  await page.locator("#retry").click();
  await expect(page.locator("section img")).toHaveCount(3);
  await expect(page.locator("#openSettings")).toBeEnabled();
});
