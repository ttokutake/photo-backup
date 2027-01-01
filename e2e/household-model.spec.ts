import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, test } from "@playwright/test";

type Member = "a" | "b";
type Step = Record<Member, number> & {
  event: { member: Member; op: string; status: number };
};
const members = ["a", "b"] as const;
const jpeg = readFileSync("tests/fixtures/night-thumb.jpg");
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("Quint household trace matches the Worker at the shared capacity boundary", async ({
  request,
  baseURL,
}, info) => {
  const cli = createRequire(import.meta.url).resolve(
    "@informalsystems/quint/dist/src/cli.js",
  );
  execFileSync(process.execPath, [
    cli,
    "test",
    "tests/spec/household.qnt",
    "--backend",
    "typescript",
    "--out-itf",
    info.outputPath("{test}.json"),
  ]);
  const { states }: { states: Step[] } = JSON.parse(
    readFileSync(info.outputPath("boundaryTest.json"), "utf8"),
    (_, v) => (v?.["#bigint"] === undefined ? v : Number(v["#bigint"])),
  );
  expect(states.at(-1)).toMatchObject({ a: 1, b: 3 });
  const space = randomUUID();
  const headers = (user: Member) => ({
    "x-test-space": space,
    "x-scenario": user,
    "X-Photo-Member": user,
    Origin: String(baseURL),
  });
  const reserve = (user: Member, bytes: number, hash: string) =>
    request.post("/api/uploads", {
      headers: headers(user),
      data: {
        title: "same.jpg",
        type: "image/jpeg",
        bytes,
        hashes: Array(Math.ceil(bytes / (8 * 1024 * 1024))).fill(hash),
      },
    });

  // マニフェストだけで容量を予約し、原本 2 件とプレビュー 1 件の分だけ空けておく。
  const seeded = JSON.parse(readFileSync(".seed/catalog.json", "utf8")).reduce(
    (sum: number, row: { bytes: number; thumbnailBytes: number }) =>
      sum + row.bytes + row.thumbnailBytes,
    0,
  );
  let remaining =
    100_000_000_000 - seeded - 2 * jpeg.length - (7 + 1) * 128 * 1024;
  for (let i = 0; i < 7; i++) {
    const bytes = Math.min(15_000_000_000, remaining);
    expect((await reserve("a", bytes, sha(Buffer.from([i])))).status()).toBe(
      200,
    );
    remaining -= bytes;
  }
  const ids: Partial<Record<Member, string>> = {};
  for (const state of states.slice(1)) {
    const { member, op, status } = state.event;
    const other = member === "a" ? "b" : "a";
    const id = ids[member];
    if (op === "start") {
      const response = await reserve(member, jpeg.length, sha(jpeg));
      expect(response.status(), `reservation for ${member}`).toBe(status);
      if (status === 200) {
        const receipt = await response.json();
        expect(receipt.id).toEqual(expect.any(String));
        if (id) expect(receipt.id).toBe(id);
        expect(receipt.id).not.toBe(ids[other]);
        expect(receipt.complete).toBe(state[member] >= 3);
        ids[member] = receipt.id;
      }
    } else if (op === "remove") {
      const response = await request.delete(`/api/media/${id}`, {
        headers: headers(member),
      });
      expect(response.status()).toBe(status);
    } else if (op === "share" || op === "revoke" || op === "foreign") {
      const response = await request.fetch(`/api/media/${id}/share`, {
        headers: headers(op === "foreign" ? other : member),
        method: op === "share" ? "PUT" : "DELETE",
      });
      expect(response.status()).toBe(status);
    } else {
      const data = op === "finish" ? Buffer.alloc(0) : Buffer.from(jpeg);
      if (op === "corrupt") data[data.length - 1] ^= 1;
      expect(
        (
          await request.put(
            `/api/uploads/${id}/${op === "finish" ? "finish" : "0"}`,
            { headers: headers(member), data },
          )
        ).status(),
      ).toBe(status);
    }
    for (const viewer of members) {
      const opts = { headers: headers(viewer) };
      const list = await (await request.get("/api/media", opts)).json();
      for (const owner of members) {
        const key = ids[owner];
        if (!key) continue;
        const allowed =
          state[owner] === 4 || (owner === viewer && state[owner] === 3);
        const row = list.find((entry: { id: string }) => entry.id === key);
        if (allowed)
          expect(row).toMatchObject({
            mine: viewer === owner,
            shared: state[owner] === 4,
          });
        else expect(row).toBeUndefined();
        const body = await request.get(`/api/media/${key}/original`, opts);
        expect(body.status()).toBe(allowed ? 200 : 404);
        if (allowed) expect((await body.body()).equals(jpeg)).toBe(true);
        else expect(body.headers()["x-mock-reads"]).toBe("0");
      }
    }
    if (op === "remove" && status === 204) delete ids[member];
  }
});
