import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hash, audit as inspect } from "./access.mjs";
import { manifest, publish } from "./release.mjs";

function setup(ctx) {
  const temp = mkdtempSync(join(tmpdir(), "release-"));
  ctx.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, "release");
  for (const path of ["bundle", "dist/assets"])
    mkdirSync(join(dir, path), { recursive: true });
  for (const path of [
    "bundle/worker.js",
    "dist/assets/index-a.js",
    "dist/assets/index-b.css",
    "dist/icon-180.png",
    "dist/icon-192.png",
    "dist/icon-512.png",
    "dist/index.html",
    "dist/manifest.webmanifest",
  ])
    writeFileSync(join(dir, path), path);
  writeFileSync(join(dir, "wrangler.jsonc"), readFileSync("wrangler.jsonc"));
  const id = () => crypto.randomUUID();
  const t = {
    host: "photo-backup.example.workers.dev",
    B2_REGION: "us-west-000",
    B2_BUCKET: "example",
    SHARE_EPOCH: id(),
  };
  const env = {
    PHOTO_BACKUP_MODE: "publish",
    GITHUB_RUN_ID: "123",
    GITHUB_SHA: "b".repeat(40),
    TRUSTED_MAIN: "b".repeat(40),
    CLOUDFLARE_ACCOUNT_ID: "c".repeat(32),
    PHOTO_BACKUP_TARGET: JSON.stringify(t),
    CLOUDFLARE_READ_TOKEN: id(),
    CLOUDFLARE_API_TOKEN: id(),
    ACCESS_ALLOWED_EMAILS_JSON: JSON.stringify(
      ["a", "b"].map((part) => [part, "example.invalid"].join("@")),
    ),
    RUNNER_TEMP: temp,
    MANIFEST: manifest(dir, true),
  };
  const w = {
    name: "photo-backup",
    id: "a".repeat(32),
    subdomain: {
      enabled: true,
      previews_enabled: false,
      url: `https://${t.host}`,
    },
  };
  const app = {
    id: id(),
    name: "Synthetic photos",
    type: "self_hosted",
    aud: hash(id()),
    destinations: [{ type: "worker", worker_id: w.id }],
    allowed_idps: [id()],
    policies: [{ id: id(), precedence: 1 }],
  };
  env.PHOTO_BACKUP_PIN = hash(
    JSON.stringify([
      "photo-backup-v1",
      env.CLOUDFLARE_ACCOUNT_ID,
      t.host,
      w.id,
      app.id,
      app.aud,
      app.policies[0].id,
      app.allowed_idps[0],
    ]),
  );
  const trust = {
    hostHash: hash("shared-shopping-list.example.workers.dev"),
    policyTag: hash(
      JSON.stringify([
        "access-policy-v1",
        env.CLOUDFLARE_ACCOUNT_ID,
        app.policies[0].id,
      ]),
    ),
    googleSelector: hash(
      JSON.stringify([
        "basketball-news/access/google-selector/v1",
        env.CLOUDFLARE_ACCOUNT_ID,
        app.allowed_idps[0],
      ]),
    ),
  };
  const audit = (input, fetcher) => inspect(input, fetcher, trust);
  const secrets = ["B2_KEY_ID", "B2_APPLICATION_KEY"].map((name) => ({
    name,
    type: "secret_text",
  }));
  const calls = [];
  const request = async (url, opt) => {
    calls.push(url);
    assert.equal(opt.redirect, "manual");
    assert.equal(opt.credentials, "omit");
    if (url.startsWith(`${w.subdomain.url}/`)) {
      assert.equal(opt.headers, undefined);
      return Response.redirect(
        "https://example.cloudflareaccess.com/cdn-cgi/access/login/example",
        302,
      );
    }
    assert.equal(
      opt.headers.Authorization,
      `Bearer ${env.CLOUDFLARE_READ_TOKEN}`,
    );
    const prefix = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/`;
    const result = new Map([
      ["workers/workers/photo-backup", w],
      ["access/apps?page=1&per_page=50", [app]],
      [`access/apps/${app.id}`, app],
      ["workers/scripts/photo-backup/secrets", secrets],
    ]).get(url.slice(prefix.length));
    assert.ok(url.startsWith(prefix) && result);
    return Response.json({
      success: true,
      result,
      result_info: { total_count: 1 },
    });
  };
  async function authorize() {
    const { scope, audience, time } = await audit(env, request);
    Object.assign(env, { SCOPE: scope, AUDIENCE: audience, TIME: time });
  }
  return { t, env, dir, w, app, secrets, request, calls, authorize, audit };
}
test("one authorized deploy, no read credential passed to Wrangler", async (ctx) => {
  const { env, app, dir, request, authorize, calls } = setup(ctx);
  await authorize();
  assert.equal(calls.length, 7);
  const expected = env.ACCESS_ALLOWED_EMAILS_JSON;
  env.ACCESS_ALLOWED_EMAILS_JSON = JSON.stringify(
    JSON.parse(expected).reverse(),
  ).toUpperCase();
  let path;
  await publish(
    env,
    (_, args, opts) => {
      path = args[args.indexOf("--secrets-file") + 1];
      assert.equal(
        JSON.parse(readFileSync(path)).ACCESS_ALLOWED_EMAILS_JSON,
        expected,
      );
      assert.equal(opts.env.CLOUDFLARE_READ_TOKEN, undefined);
      assert.equal(opts.env.ACCESS_ALLOWED_EMAILS_JSON, undefined);
      const config = JSON.parse(readFileSync(join(dir, "wrangler.jsonc")));
      assert.equal(config.vars.AUD, `sha256:${hash(app.aud)}`);
      assert.equal(config.workers_dev, true);
      assert.equal(config.preview_urls, false);
      return {
        status: 0,
        stdout: `env.HOUSEHOLD (Household) Durable Object\nenv.ASSETS Assets\nCurrent Version ID: ${crypto.randomUUID()}\n`,
      };
    },
    request,
  );
  assert.equal(existsSync(path), false);
  assert.equal(calls.length, 13);
});
test("reject drift, unexpected exposure and missing secrets", async (ctx) => {
  const { w, env, app, secrets, request, t, audit } = setup(ctx);
  for (const [obj, key, bad] of [
    [w, "id", "other"],
    [w.subdomain, "previews_enabled", true],
    [app, "destinations", []],
    [app, "allowed_idps", []],
    [app, "options_preflight_bypass", true],
    [app, "aud", ""],
    [app.policies[0], "id", "other"],
    [app.policies[0], "decision", "bypass"],
    [app, "policies", [...app.policies, ...app.policies]],
    [secrets[0], "name", "SEED"],
    [secrets[1], "name", "other"],
  ]) {
    const old = obj[key];
    obj[key] = bad;
    await assert.rejects(audit(env, request));
    obj[key] = old;
  }
  for (const key of Object.keys(t))
    await assert.rejects(
      audit(
        {
          ...env,
          PHOTO_BACKUP_TARGET: JSON.stringify({ ...t, [key]: undefined }),
        },
        request,
      ),
    );
  for (const reply of [
    new Response(),
    Response.redirect("https://example.invalid/"),
    new Response(null, { status: 403 }),
  ]) {
    await assert.rejects(
      audit(env, (url, opt) =>
        url.endsWith("/api/media") ? reply : request(url, opt),
      ),
    );
  }
});
test("stop before CLI on replay, incomplete settings, missing login or artifact mutation", async (ctx) => {
  const { authorize, env, t, dir, request } = setup(ctx);
  await authorize();
  let invoked = false;
  const execute = () => {
    invoked = true;
  };
  for (const patch of [
    { PHOTO_BACKUP_MODE: "" },
    { PHOTO_BACKUP_PIN: "" },
    { PHOTO_BACKUP_PIN: hash("other") },
    { ACCESS_ALLOWED_EMAILS_JSON: "[]" },
    { CLOUDFLARE_API_TOKEN: "" },
    { GITHUB_RUN_ID: "999" },
    { AUDIENCE: hash("other") },
    { TIME: "1" },
    { PHOTO_BACKUP_TARGET: JSON.stringify({ ...t, B2_BUCKET: "another" }) },
  ])
    await assert.rejects(publish({ ...env, ...patch }, execute, request));
  await assert.rejects(publish(env, execute, () => new Response()));
  writeFileSync(join(dir, "bundle/worker.js"), "altered");
  await assert.rejects(publish(env, execute, request));
  writeFileSync(join(dir, "dist/.hidden"), "extra");
  assert.throws(() => manifest(dir));
  assert.equal(invoked, false);
});
test("never treat successful CLI exit alone as a release", async (ctx) => {
  const { authorize, env, request } = setup(ctx);
  await authorize();
  await assert.rejects(
    publish(env, () => ({ status: 0, stdout: "" }), request),
  );
});
test("only a manual initial audit with publishing off can produce a digest, never a receipt", async (ctx) => {
  const { env, request, app, calls, w, audit } = setup(ctx);
  const initial = {
    ...env,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_ACTOR: "ttokutake",
    GITHUB_TRIGGERING_ACTOR: "ttokutake",
    PIN_CANDIDATE: "true",
    PHOTO_BACKUP_MODE: "",
    PHOTO_BACKUP_PIN: "",
  };
  for (const patch of [
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_ACTOR: "other" },
    { PHOTO_BACKUP_MODE: "publish" },
    { PHOTO_BACKUP_PIN: env.PHOTO_BACKUP_PIN },
    { PIN_CANDIDATE: "false" },
    { TRUSTED_MAIN: "other" },
  ])
    await assert.rejects(audit({ ...initial, ...patch }, request));
  assert.equal(calls.length, 0);
  const candidate = await audit(initial, request);
  assert.deepEqual(candidate, { pin: env.PHOTO_BACKUP_PIN });
  assert.match(candidate.pin, /^[a-f0-9]{64}$/);
  assert.equal(calls.length, 7);
  for (const [obj, key, value] of [
    [app.policies[0], "id", crypto.randomUUID()],
    [app, "allowed_idps", [crypto.randomUUID()]],
    [app, "aud", hash("changed")],
  ]) {
    const before = obj[key];
    obj[key] = value;
    if (key !== "aud") await assert.rejects(audit(initial, request));
    await assert.rejects(audit(env, request));
    obj[key] = before;
  }
  w.id = "e".repeat(32);
  app.destinations[0].worker_id = w.id;
  await assert.rejects(audit(env, request));
  app.policies[0].decision = "bypass";
  await assert.rejects(audit(initial, request));
});
test("only a single visible application can lead to a detail request", async (ctx) => {
  const { audit, env, request, calls, app, t } = setup(ctx);
  const first = "access/apps?page=1&per_page=50",
    second = "access/apps?page=2&per_page=50";
  const page = (rows, info) =>
    Response.json({ success: true, result: rows, result_info: info });
  const run = (rows, info, next = []) =>
    audit(env, (url, opt) =>
      url.endsWith(first)
        ? page(rows, info)
        : url.endsWith(second)
          ? page(next)
          : request(url, opt),
    );
  for (const [rows, info, next] of [
    [[], { total_count: 0 }],
    [[app, app]],
    [[app], { total_count: 2 }],
    [[app], { total_pages: 2 }],
    [[app], { page: 2 }],
    [[app], { count: 0 }],
    [[app], undefined, [app]],
    [[{ ...app, id: "../path" }]],
    [
      [
        {
          ...app,
          destinations: [{ ...app.destinations[0], uri: "other.invalid" }],
        },
      ],
    ],
    [
      [
        {
          ...app,
          destinations: [{ type: "worker", worker_id: "b".repeat(32) }],
        },
      ],
    ],
  ])
    await assert.rejects(run(rows, info, next));
  await assert.rejects(
    audit(env, (url, opt) =>
      url.endsWith(first)
        ? new Response(null, { status: 403 })
        : request(url, opt),
    ),
  );
  await assert.rejects(
    audit(
      {
        ...env,
        PHOTO_BACKUP_TARGET: JSON.stringify({ ...t, app: crypto.randomUUID() }),
      },
      request,
    ),
  );
  assert.ok(calls.every((url) => !url.includes("/access/apps/")));
  await run([{ ...app, aud: undefined }]);
  await run([app], {
    total_count: 1,
    total_pages: 1,
    page: 1,
    per_page: 50,
    count: 1,
  });
  await audit(
    { ...env, PHOTO_BACKUP_TARGET: JSON.stringify({ ...t, app: app.id }) },
    request,
  );
  for (const patch of [
    { name: "changed" },
    { aud: hash("other") },
    { id: crypto.randomUUID() },
    { policies: [{ id: crypto.randomUUID(), precedence: 1 }] },
    { allowed_idps: [crypto.randomUUID()] },
  ])
    await assert.rejects(run([{ ...app, ...patch }], { total_count: 1 }));
  app.id = crypto.randomUUID();
  await assert.rejects(audit(env, request));
});
