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
import { audit, hash } from "./access.mjs";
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
    worker: "a".repeat(32),
    host: "photo-backup.example.workers.dev",
    app: id(),
    policy: id(),
    idp: id(),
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
    MEMBERS: JSON.stringify([id(), id()]),
    RUNNER_TEMP: temp,
    MANIFEST: manifest(dir, true),
  };
  const w = {
    name: "photo-backup",
    id: t.worker,
    subdomain: {
      enabled: true,
      previews_enabled: false,
      url: `https://${t.host}`,
    },
  };
  const app = {
    id: t.app,
    type: "self_hosted",
    aud: hash(id()),
    destinations: [{ type: "worker", worker_id: t.worker }],
    allowed_idps: [t.idp],
    policies: [{ id: t.policy, precedence: 1 }],
  };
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
      [`access/apps/${t.app}`, app],
      ["workers/scripts/photo-backup/secrets", secrets],
    ]).get(url.slice(prefix.length));
    assert.ok(url.startsWith(prefix) && result);
    return Response.json({ success: true, result });
  };
  async function authorize() {
    const { scope, audience, time } = await audit(env, request);
    Object.assign(env, { SCOPE: scope, AUDIENCE: audience, TIME: time });
  }
  return { t, env, dir, w, app, secrets, request, calls, authorize };
}
test("one authorized deploy, no read credential passed to Wrangler", async (ctx) => {
  const { env, app, dir, request, authorize, calls } = setup(ctx);
  await authorize();
  assert.equal(calls.length, 6);
  let path;
  await publish(
    env,
    (_, args, opts) => {
      path = args[args.indexOf("--secrets-file") + 1];
      assert.equal(JSON.parse(readFileSync(path)).MEMBERS, env.MEMBERS);
      assert.equal(opts.env.CLOUDFLARE_READ_TOKEN, undefined);
      assert.equal(opts.env.MEMBERS, undefined);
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
  assert.equal(calls.length, 12);
});
test("reject drift, unexpected exposure and missing secrets", async (ctx) => {
  const { w, env, app, secrets, request, t } = setup(ctx);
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
    { MEMBERS: "[]" },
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
