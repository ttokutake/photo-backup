// 管理操作は隔離した workerd のテスト環境に限る。アプリも開発サーバーも
// 任意の SQL を実行するハンドラーを公開しない。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";

// workerd 内に渡す検査用関数は、型除去後の関数本体だけで実行できるようにする。
type Open = (env?: object) => {
  fetch(req: Request): Promise<Response>;
  alarm(): Promise<void>;
};
async function exercise(storage: DurableObjectStorage, open: Open) {
  const { sql } = storage;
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
  const rejects = (fn: () => unknown) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  let app = open();
  const freshCatalog = snapshot().pins === 0;
  // 既存の目録に本人登録表がない場合は、新しい表を作る前に停止する。
  sql.exec("ALTER TABLE identities RENAME TO saved_identities");
  const blocked =
    rejects(open) && rejects(() => sql.exec("SELECT 1 FROM identities"));
  sql.exec("ALTER TABLE saved_identities RENAME TO identities");
  const call = (
    slot: string,
    subject: string,
    init: { method?: string; body?: string } = {},
    path = "media",
  ) =>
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
  const stamp = async (slot: string, subject: string) =>
    (await call(slot, subject)).headers.get("X-Photo-Generation");
  const stampA = await stamp("a", a);
  const stampB = await stamp("b", b);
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
  const state = () =>
    JSON.stringify([
      sql.exec("SELECT * FROM media ORDER BY id").toArray(),
      sql.exec("SELECT * FROM identities ORDER BY slot").toArray(),
      sql.exec("SELECT * FROM generation").toArray(),
      sql.exec("SELECT * FROM expiry ORDER BY id").toArray(),
    ]);
  const original = state();
  open();
  app = open();
  const retained =
    original === state() &&
    !!stampA &&
    !!stampB &&
    stampA !== stampB &&
    (await stamp("a", a)) === stampA &&
    (await stamp("b", b)) === stampB &&
    (await call("a", c)).status === 403 &&
    (await (await call("b", b)).json()).length === 1 &&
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
    freshCatalog,
    blocked,
    busy,
    staleFinish,
    noResurrection,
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
// 合成の時計と S3 応答だけで期限境界・クラッシュ後の再試行を確認する。
async function expiry(storage: DurableObjectStorage, open: Open) {
  const { sql } = storage;
  const day = 86400000;
  const now = Date.now();
  const check = (ok: unknown, name: string) => {
    if (!ok) throw Error(name);
  };
  type Reply = (r: Request) => Response | Promise<Response>;
  let reply: Reply = () => {
    throw Error("unexpected S3");
  };
  const env = {
    B2_BUCKET: "local-fixtures",
    B2_REGION: "us-west-004",
    B2_KEY_ID: crypto.randomUUID(),
    B2_APPLICATION_KEY: crypto.randomUUID(),
    OBJECTS: { fetch: (r: Request) => reply(r) },
  };
  const app = open(env);
  const reserve = async (bytes = 10) => {
    const body = JSON.stringify({
      title: "a.jpg",
      bytes,
      type: "image/jpeg",
      hashes: Array(Math.ceil(bytes / 8388608)).fill("a".repeat(64)),
    });
    return app.fetch(
      new Request("https://test.invalid/api/uploads", {
        method: "POST",
        headers: {
          "X-Owner": "a",
          "X-Subject": "a".repeat(64),
          "X-Share-Epoch": "initial",
          "Content-Length": String(body.length),
        },
        body,
      }),
    );
  };
  const pending = () =>
    sql.exec("SELECT count(*) AS n FROM media WHERE ready=0").one().n;
  const used = () =>
    sql.exec<{ used: number }>("SELECT used FROM usage").one().used;
  const due = () =>
    sql.exec<{ due: number }>("SELECT due FROM expiry").one().due;
  const advance = () => sql.exec("UPDATE expiry SET due=?", Date.now() - 1);
  const state = (values: object) =>
    sql.exec(
      "UPDATE media SET pending=json_patch(pending,?) WHERE ready=0",
      JSON.stringify(values),
    );
  const { id } = await (await reserve()).json();
  check(
    due() >= now + 7 * day &&
      ((await storage.getAlarm()) ?? 0) >= now + 7 * day,
    "deadline",
  );
  sql.exec("DELETE FROM expiry");
  open(env);
  check(due() >= now + 7 * day, "legacy");
  advance();
  await reserve();
  await app.alarm();
  check(pending() === 1 && due() >= now + 7 * day, "renewed");
  sql.exec(
    "UPDATE media SET ready=1,recipient='partner',pending=NULL,reserved=10 WHERE id=?",
    id,
  );
  await app.alarm();
  check(!pending() && used() === 10, "ready");
  await reserve(11);
  advance();
  await app.alarm();
  check(!pending() && used() === 10, "empty");
  const multi = 8388609;
  await reserve(multi);
  state({ uploadId: "example" });
  advance();
  // 不明な404と、取消後に想定外の完成品がある場合は、どちらも解放しない。
  reply = () => new Response(null, { status: 404 });
  await app.alarm();
  check(pending() === 1 && due() >= now + day, "unknown 404");
  advance();
  const identity = JSON.parse(
    sql.exec<{ data: string }>("SELECT data FROM media WHERE ready=0").one()
      .data,
  ).identity;
  reply = (r) =>
    r.method === "DELETE"
      ? new Response(null, { status: 204 })
      : new Response(null, {
          headers: {
            "content-length": String(multi),
            "x-amz-meta-identity": identity,
          },
        });
  await app.alarm();
  check(pending() === 1 && due() >= now + day, "unexpected completion");
  advance();
  let busy: number | undefined;
  reply = async (r) => {
    if (r.method === "DELETE") {
      busy = (await reserve(multi)).status;
      return new Response("<Error><Code>NoSuchUpload</Code></Error>", {
        status: 404,
      });
    }
    return new Response(null, { status: 403 });
  };
  await app.alarm();
  check(
    busy === 409 && pending() === 1 && due() >= now + day && used() > multi,
    "ambiguous",
  );
  advance();
  reply = (r) =>
    new Response(
      r.method === "DELETE" ? "<Error><Code>NoSuchUpload</Code></Error>" : null,
      { status: 404 },
    );
  await app.alarm();
  check(!pending() && used() === 10, "abort");
  for (const multipart of [false, true]) {
    const bytes = multipart ? multi : 11;
    const { id } = await (await reserve(bytes)).json();
    state({
      ...(multipart
        ? { uploadId: "done", completing: true }
        : { putting: true }),
      thumbnail: 3,
    });
    advance();
    const identity = JSON.parse(
      sql.exec<{ data: string }>("SELECT data FROM media WHERE ready=0").one()
        .data,
    ).identity;
    const prefix = `photo-backup/v1/${id}`;
    const keys = new Set([`${prefix}.jpg`, `${prefix}-thumb.jpg`]);
    let permit = false;
    reply = (r) => {
      const url = new URL(r.url);
      const key = url.pathname.slice("/local-fixtures/".length);
      if (url.searchParams.has("uploadId"))
        return new Response("<Error><Code>NoSuchUpload</Code></Error>", {
          status: 404,
        });
      if (r.method === "HEAD")
        return keys.has(key)
          ? new Response(null, {
              headers: {
                "content-length": String(
                  key.endsWith("-thumb.jpg") ? 3 : bytes,
                ),
                "x-amz-meta-identity": identity,
              },
            })
          : new Response(null, { status: 404 });
      if (!permit) return new Response(null, { status: 403 });
      if (url.searchParams.has("versions"))
        return new Response(
          `<ListVersionsResult><Name>local-fixtures</Name><Prefix>${prefix}</Prefix><IsTruncated>false</IsTruncated>${[...keys].map((k) => `<Version><Key>${k}</Key><VersionId>v</VersionId><Size>1</Size></Version>`).join("")}</ListVersionsResult>`,
        );
      if (
        r.method !== "DELETE" ||
        url.searchParams.get("versionId") !== "v" ||
        !keys.delete(key)
      )
        throw Error("scope");
      return new Response(null, { status: keys.size ? 503 : 204 });
    };
    await app.alarm();
    check(pending() === 1 && keys.size === 2 && used() > bytes, "forbidden");
    permit = true;
    advance();
    await app.alarm();
    check(
      pending() === 1 &&
        keys.size === 1 &&
        (await reserve(bytes)).status === 409,
      "partial",
    );
    advance();
    await app.alarm();
    check(keys.size === 0 && !pending() && used() === 10, "retry");
  }
  return sql
    .exec(
      "SELECT count(*) AS n FROM media WHERE ready=1 AND recipient='partner'",
    )
    .one().n;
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
          async alarm(){}
          async fetch(request){
            if(new URL(request.url).pathname==="/expiry")return Response.json(await (${expiry.toString()})(this.ctx.storage,env=>new Household(this.ctx,env)));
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
  assert.equal(
    await (
      await ns.getByName("expiry").fetch("https://test.invalid/expiry")
    ).json(),
    1,
  );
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
    freshCatalog: true,
    blocked: true,
    busy: 409,
    staleFinish: 409,
    noResurrection: true,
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
