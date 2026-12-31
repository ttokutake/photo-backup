// 管理操作は隔離した workerd のテスト環境に限る。アプリも開発サーバーも
// 任意の SQL を実行するハンドラーを公開しない。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";

async function exercise(storage, open) {
  const { sql, kv } = storage;
  const a = "a".repeat(64),
    b = "b".repeat(64),
    c = "c".repeat(64);
  const reset =
    "INSERT INTO catalog_reset(confirmation) VALUES ('RESET PHOTO BACKUP')";
  const snapshot = () =>
    sql
      .exec(`SELECT
    (SELECT count(*) FROM identities) pins,
    (SELECT count(*) FROM media) items,
    (SELECT count(*) FROM media WHERE ready=0) pending,
    (SELECT count(recipient) FROM media) grants,
    (SELECT count(*) FROM generation) epochs,
    (SELECT count(*) FROM catalog_reset) commands,
    (SELECT used FROM usage WHERE id=1) used`)
      .one();
  const rejects = (fn) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  kv.put("identity:a", a);
  kv.put("identity:b", a);
  const rollback =
    rejects(open) && kv.get("identity:a") === a && kv.get("identity:b") === a;
  kv.put("identity:b", b);
  open();
  const migrated =
    kv.get("identity:a") === undefined && kv.get("identity:b") === undefined;
  kv.put("identity:a", c);
  const conflict = rejects(open) && kv.get("identity:a") === c;
  kv.delete("identity:a");
  const app = open();
  const call = (slot, subject, init = {}, path = "media") =>
    app.fetch(
      new Request(`https://test.invalid/api/${path}`, {
        ...init,
        headers: {
          "Content-Length": String(init.body?.length ?? 0),
          "X-Owner": slot,
          "X-Subject": subject,
          "X-Share-Epoch": "epoch",
        },
      }),
    );
  const reserve = () =>
    call(
      "a",
      a,
      {
        method: "POST",
        body: JSON.stringify({
          title: "sample.jpg",
          bytes: 10,
          type: "image/jpeg",
          hashes: [a],
        }),
      },
      "uploads",
    );
  const wrong = (await call("a", c)).status;
  const first = await reserve();
  if (!first.ok) return { status: first.status };
  const { id } = await first.json();
  sql.exec("UPDATE media SET ready=1,pending=NULL,reserved=10 WHERE id=?", id);
  await call("a", a, { method: "PUT" }, `media/${id}/share`);
  const shared = (await (await call("b", b)).json()).length;
  await call(
    "b",
    b,
    {
      method: "POST",
      body: JSON.stringify({
        title: "pending.jpg",
        bytes: 10,
        type: "image/jpeg",
        hashes: [a],
      }),
    },
    "uploads",
  );
  // 撮影日を持たない既存の確定行と予約行に、初回起動で索引だけを追加する。
  sql.exec("DROP INDEX by_capture");
  const original = JSON.stringify(
    sql.exec("SELECT * FROM media ORDER BY id").toArray(),
  );
  kv.put("identity:a", a);
  open();
  open();
  const retained =
    original ===
      JSON.stringify(sql.exec("SELECT * FROM media ORDER BY id").toArray()) &&
    (await (await call("a", a, {}, "media?period=unknown")).json()).length ===
      1;
  const before = snapshot();
  const typo = rejects(() =>
    sql.exec("INSERT INTO catalog_reset VALUES('RESET')"),
  );
  sql.exec(
    "CREATE TRIGGER interrupt_reset BEFORE DELETE ON identities BEGIN SELECT RAISE(ABORT,'stop'); END",
  );
  const interrupted = rejects(() => sql.exec(reset));
  const preserved = snapshot();
  sql.exec("DROP TRIGGER interrupt_reset");
  const inflight = reserve();
  sql.exec(reset);
  const after = snapshot();
  const empty = await (await call("a", a)).json();
  const stale = (await inflight).status;
  const duplicate = (await call("b", a)).status;
  const rebind = (await call("b", c)).status;
  const previous = (
    await open().fetch(
      new Request("https://test.invalid/api/media", {
        headers: { "X-Owner": "b", "X-Subject": b },
      }),
    )
  ).status;
  const fresh = await (await reserve()).json();
  const restarted = snapshot();
  // 初期化時点で本文を読み込み中の確定リクエストを再現する。
  sql.exec(
    "UPDATE media SET pending=? WHERE id=?",
    JSON.stringify({ hashes: [a], tags: ["confirmed"] }),
    fresh.id,
  );
  const finishing = call(
    "a",
    a,
    { method: "PUT", body: "" },
    `uploads/${fresh.id}/finish`,
  );
  const busy = (await call("a", a, { method: "POST" }, "trial-reset")).status;
  sql.exec(reset);
  const staleFinish = (await finishing).status;
  open();
  const noResurrection = JSON.stringify(snapshot()) === JSON.stringify(after);
  return {
    retained,
    conflict,
    busy,
    staleFinish,
    noResurrection,
    rollback,
    migrated,
    wrong,
    shared,
    before,
    typo,
    interrupted,
    preserved,
    after,
    empty,
    stale,
    duplicate,
    rebind,
    previous,
    fresh: fresh.complete === false && fresh.next === 0 && fresh.id !== id,
    restarted,
  };
}
const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
const runtime = new Miniflare({
  cf: false,
  host: "127.0.0.1",
  port: 0,
  telemetry: { enabled: false },
  workers: [
    {
      config: {
        name: "fixture",
        compatibilityDate: config.compatibility_date,
        manifest: {
          mainModule: "fixture.js",
          modulesRoot: process.cwd(),
          modules: {
            "worker.js": {
              type: "esm",
              contents: readFileSync("bundle/worker.js", "utf8"),
            },
            "fixture.js": {
              type: "esm",
              contents: `
        import {DurableObject} from "cloudflare:workers";
        import {Household} from "./worker.js";
        export class Fixture extends DurableObject {
          async fetch(){
            return Response.json(await (${exercise.toString()})(this.ctx.storage,()=>new Household(this.ctx,{})));
          }
        }
        export default {fetch:()=>new Response(null,{status:404})};`,
            },
          },
        },
        exports: { Fixture: { type: "durable-object", storage: "sqlite" } },
        env: {
          FIXTURE: {
            type: "durable-object",
            worker: "fixture",
            exportName: "Fixture",
          },
        },
      },
    },
  ],
});
try {
  const ns = await runtime.getDurableObjectNamespace("FIXTURE");
  const response = await ns.getByName("catalog").fetch("https://test.invalid/");
  const actual = await response.json();
  const before = {
    pins: 2,
    items: 2,
    pending: 1,
    grants: 1,
    epochs: 1,
    commands: 0,
    used: 131092,
  };
  assert.deepEqual(actual, {
    retained: true,
    conflict: true,
    busy: 409,
    staleFinish: 409,
    noResurrection: true,
    rollback: true,
    migrated: true,
    wrong: 403,
    shared: 1,
    before,
    typo: true,
    interrupted: true,
    preserved: before,
    after: {
      pins: 0,
      items: 0,
      pending: 0,
      grants: 0,
      epochs: 0,
      commands: 0,
      used: 0,
    },
    empty: [],
    stale: 409,
    duplicate: 403,
    rebind: 200,
    previous: 403,
    fresh: true,
    restarted: {
      pins: 2,
      items: 1,
      pending: 1,
      grants: 0,
      epochs: 1,
      commands: 0,
      used: 131082,
    },
  });
} finally {
  await runtime.dispose();
}
