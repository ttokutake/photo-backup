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

for (const denied of [false, true])
  test(`catalog ID ${denied ? "manual selection" : "clipboard"} needs no new requests and clears on expiry`, async ({
    page,
  }) => {
    await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
    await page.addInitScript((fail) => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text: string) => {
            if (fail) throw Error();
            Object.assign(window, { copied: text });
          },
        },
      });
    }, denied);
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
    await page.locator("#catalog summary").click();
    const field = page.getByRole("textbox", { name: "目録 ID" });
    await expect(field).toHaveValue(id);
    const copy = page.getByRole("button", { name: "目録 ID をコピー" });
    await expect(copy).toBeInViewport();
    expect(
      await page
        .locator("#settings")
        .evaluate((d) => d.scrollWidth <= d.clientWidth),
    ).toBe(true);
    await copy.click();
    if (denied) {
      await expect(page.locator("#catalog")).toContainText("全選択");
      expect(
        await field.evaluate((el: HTMLTextAreaElement) =>
          el.value.slice(el.selectionStart, el.selectionEnd),
        ),
      ).toBe(id);
    } else {
      await expect(page.locator("#catalog")).toContainText("コピーしました");
      expect(await page.evaluate(() => Reflect.get(window, "copied"))).toBe(id);
    }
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
    await expect(page.locator("#catalog")).toHaveCount(0);
    await expect(page.locator("#openSettings")).toBeDisabled();
  });

test("missing or malformed catalog header preserves the gallery without copy controls", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders({ "x-test-space": randomUUID() });
  for (const value of [undefined, "invalid"]) {
    await page.route("**/api/media", async (route) => {
      const response = await route.fetch();
      const headers = response.headers();
      if (value) headers[header] = value;
      else delete headers[header];
      await route.fulfill({ response, headers });
    });
    await page.goto("/");
    await expect(page.locator("section img")).toHaveCount(3);
    await page.locator("#openSettings").click();
    await expect(page.locator("#settings")).toBeVisible();
    await expect(page.locator("#catalog")).toHaveCount(0);
    await page.unroute("**/api/media");
  }
});
