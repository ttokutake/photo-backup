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
import { auditFailureCode, hash, audit as inspect } from "./access.mjs";
import { manifest, publish as release, releaseCode } from "./release.mjs";

function setup(ctx) {
  const temp = mkdtempSync(join(tmpdir(), "release-"));
  ctx.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, "release");
  mkdirSync(join(dir, "bundle"), { recursive: true });
  writeFileSync(join(dir, "bundle/worker.js"), "synthetic");
  writeFileSync(join(dir, "wrangler.jsonc"), readFileSync("wrangler.jsonc"));
  const id = () => crypto.randomUUID();
  const host = "photo-backup.example.workers.dev";
  const t = {
    B2_REGION: "us-west-000",
    B2_BUCKET: "example",
    SHARE_EPOCH: id(),
  };
  const env = {
    GITHUB_EVENT_NAME: "push",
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
      url: `https://${host}`,
    },
  };
  const app = {
    id: id(),
    name: "Synthetic photos",
    type: "self_hosted",
    session_duration: "168h",
    auto_redirect_to_identity: true,
    aud: hash(id()),
    destinations: [{ type: "worker", worker_id: w.id }],
    allowed_idps: [id()],
    policies: [{ id: id(), precedence: 1 }],
  };
  function expectedPin(legacy) {
    return hash(
      JSON.stringify([
        "photo-backup-v1",
        env.CLOUDFLARE_ACCOUNT_ID,
        host,
        w.id,
        app.id,
        app.aud,
        app.policies[0].id,
        app.allowed_idps[0],
        legacy ? "Household" : "HouseholdV2",
        legacy ? "v1" : "v2",
        (legacy ? "a" : "b").repeat(32),
      ]),
    );
  }
  env.PHOTO_BACKUP_PIN = expectedPin(true);
  env.PHOTO_BACKUP_SQLITE_PIN = sqliteConfirmation(
    env.PHOTO_BACKUP_PIN,
    "a".repeat(32),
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
  const audit = (input, fetcher, note) => inspect(input, fetcher, trust, note);
  const secrets = ["B2_KEY_ID", "B2_APPLICATION_KEY"].map((name) => ({
    name,
    type: "secret_text",
  }));
  const version = {
    id: id(),
    migration_tag: "v1",
    bindings: [
      ...secrets,
      {
        name: "HOUSEHOLD",
        class_name: "Household",
        type: "durable_object_namespace",
        namespace_id: "a".repeat(32),
      },
    ],
  };
  const deployment = {
    versions: [{ version_id: version.id, percentage: 100 }],
  };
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
    if (opt.headers.Authorization === `Bearer ${env.CLOUDFLARE_API_TOKEN}`)
      assert.ok(
        [
          "/workers/services/photo-backup",
          "/workers/workers/photo-backup",
          "/workers/workers/photo-backup/versions/latest",
          "/workers/scripts/photo-backup/deployments?per_page=1",
        ].some((path) => url.endsWith(path)),
      );
    else
      assert.equal(
        opt.headers.Authorization,
        `Bearer ${env.CLOUDFLARE_READ_TOKEN}`,
      );
    const prefix = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/`;
    const result = new Map([
      [
        "workers/services/photo-backup",
        { default_environment: { script: { migration_tag: "v1" } } },
      ],
      ["workers/workers/photo-backup", w],
      ["access/apps?page=1&per_page=50", [app]],
      [`access/apps/${app.id}`, app],
      ["workers/workers/photo-backup/versions/latest", version],
      [
        "workers/scripts/photo-backup/deployments?per_page=1",
        { deployments: [deployment] },
      ],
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
  const publish = (e, cli, fetcher) => release(e, cli, fetcher, trust);
  return {
    t,
    env,
    dir,
    w,
    app,
    expectedPin,
    secrets,
    version,
    deployment,
    request,
    calls,
    authorize,
    audit,
    publish,
    host,
  };
}
function dashboard({ version, deployment }) {
  version.created_on = "2026-12-29T00:00:00.000Z";
  deployment.created_on = "2026-12-29T00:00:00.123456Z";
  version.bindings.splice(2, 0, { name: "ASSETS", type: "assets" });
  version.assets = { config: {} };
}
function deploy({ version, deployment, secrets }, legacy = false) {
  version.id = crypto.randomUUID();
  deployment.versions = [{ version_id: version.id, percentage: 100 }];
  version.created_on = deployment.created_on = "2026-12-31T00:00:00Z";
  delete version.assets;
  version.migration_tag = legacy ? "v1" : "v2";
  version.bindings = [
    ...secrets.slice(0, 2),
    { name: "ACCESS_ALLOWED_EMAILS_JSON", type: "secret_text" },
    {
      name: "HOUSEHOLD",
      type: "durable_object_namespace",
      class_name: legacy ? "Household" : "HouseholdV2",
      namespace_id: (legacy ? "a" : "b").repeat(32),
    },
  ];
  return {
    status: 0,
    stdout: `env.HOUSEHOLD (HouseholdV2) Durable Object\nCurrent Version ID: ${version.id}\n`,
  };
}
async function currentApp(ctx) {
  const state = setup(ctx);
  const { env } = state;
  deploy(state);
  env.PHOTO_BACKUP_PIN = state.expectedPin(false);
  env.PHOTO_BACKUP_SQLITE_PIN = sqliteConfirmation(
    env.PHOTO_BACKUP_PIN,
    "b".repeat(32),
  );
  return state;
}
test("one authorized deploy, no read credential passed to Wrangler", async (ctx) => {
  const state = await currentApp(ctx);
  state.calls.length = 0;
  const { env, app, dir, request, authorize, calls, publish } = state;
  await authorize();
  assert.equal(calls.length, 8);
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
      assert.equal(config.assets, undefined);
      assert.deepEqual(config.secrets.required, [
        "B2_KEY_ID",
        "B2_APPLICATION_KEY",
        "ACCESS_ALLOWED_EMAILS_JSON",
      ]);
      assert.equal(config.migrations, undefined);
      assert.equal(config.workers_dev, true);
      assert.equal(config.preview_urls, false);
      return deploy(state);
    },
    request,
  );
  assert.equal(existsSync(path), false);
  assert.equal(calls.length, 20);
});
test("reject drift, unexpected exposure and missing secrets", async (ctx) => {
  const { w, env, app, secrets, request, t, audit } = setup(ctx);
  for (const [obj, key, bad] of [
    [w, "id", "other"],
    [w.subdomain, "url", "https://photo-backup.other.workers.dev"],
    [w.subdomain, "url", "https://photo-backup.example.workers.dev/path"],
    [app, "session_duration", "24h"],
    [app, "session_duration", "169h"],
    [app, "auto_redirect_to_identity", false],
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
  const { authorize, env, t, dir, request, publish } = await currentApp(ctx);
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
  mkdirSync(join(dir, "dist"));
  assert.throws(() => manifest(dir, true));
  assert.equal(invoked, false);
});
test("never treat successful CLI exit alone as a release", async (ctx) => {
  const { authorize, env, request, publish } = await currentApp(ctx);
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
  assert.equal(calls.length, 8);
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
test("daily audit is read-only, requires enabled production and uses verified Worker metadata", async (ctx) => {
  const { env, audit, t, host, app, request, calls } = setup(ctx);
  const daily = { ...env, GITHUB_EVENT_NAME: "schedule" };
  for (const patch of [
    { PHOTO_BACKUP_MODE: "" },
    { PHOTO_BACKUP_PIN: "" },
    { PIN_CANDIDATE: "true" },
    { PHOTO_BACKUP_TARGET: "" },
    { CLOUDFLARE_READ_TOKEN: "" },
  ])
    await assert.rejects(audit({ ...daily, ...patch }, request));
  assert.equal(calls.length, 0);
  assert.deepEqual(await audit(daily, request), {});
  assert.deepEqual(
    await audit(
      {
        ...daily,
        PHOTO_BACKUP_TARGET: JSON.stringify({ ...t, host, app: app.id }),
      },
      request,
    ),
    {},
  );
  await assert.rejects(
    audit(
      {
        ...daily,
        PHOTO_BACKUP_TARGET: JSON.stringify({
          ...t,
          host: "photo-backup.other.workers.dev",
        }),
      },
      request,
    ),
  );
  app.session_duration = "168h0m0s";
  assert.deepEqual(await audit(daily, request), {});
  await assert.rejects(
    audit(daily, (url, opt) =>
      url.endsWith(`/access/apps/${app.id}`)
        ? Response.json({
            success: true,
            result: { ...app, session_duration: "168h" },
          })
        : request(url, opt),
    ),
  );
});
test("release rejects Static Assets and Worker replacement", async (ctx) => {
  const { env, request, publish, dir, authorize, w } = setup(ctx);
  await authorize();
  const path = join(dir, "wrangler.jsonc");
  const config = JSON.parse(readFileSync(path));
  writeFileSync(
    path,
    JSON.stringify({
      ...config,
      assets: { directory: "./dist", run_worker_first: true },
    }),
  );
  assert.throws(() => manifest(dir, true));
  writeFileSync(path, readFileSync("wrangler.jsonc"));
  w.id = "e".repeat(32);
  let invoked = false;
  await assert.rejects(
    publish(
      env,
      () => {
        invoked = true;
      },
      request,
    ),
  );
  assert.equal(invoked, false);
});
test("audit failures expose only a local stage and bounded API category", async (ctx) => {
  const { env, request, audit, app, w, secrets, calls } = setup(ctx);
  const initial = {
    ...env,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_ACTOR: "ttokutake",
    GITHUB_TRIGGERING_ACTOR: "ttokutake",
    PIN_CANDIDATE: "true",
    PHOTO_BACKUP_MODE: "",
    PHOTO_BACKUP_PIN: "",
  };
  const privateText = JSON.stringify(env);
  assert.equal(auditFailureCode(new Error(privateText)), "INTERNAL");
  async function reject(code, fetcher = request, input = initial) {
    await assert.rejects(audit(input, fetcher), (error) => {
      assert.equal(auditFailureCode(error), code);
      assert.equal(error.cause, undefined);
      assert.ok(!String(error).includes(privateText));
      return true;
    });
  }
  await reject("INPUT", request, { ...initial, PHOTO_BACKUP_MODE: "publish" });
  await reject("TARGET", request, {
    ...initial,
    PHOTO_BACKUP_TARGET: `!${privateText}`,
  });
  await reject("READ_TOKEN", request, {
    ...initial,
    CLOUDFLARE_READ_TOKEN: "",
  });
  assert.equal(calls.length, 0);
  await reject("WORKER_METADATA_NETWORK", () => {
    throw Error(privateText);
  });
  for (const [status, category] of [
    [401, "UNAUTHORIZED"],
    [403, "FORBIDDEN"],
    [404, "NOT_FOUND"],
    [429, "RATE_LIMIT"],
    [500, "HTTP"],
    [200, "ENVELOPE"],
  ]) {
    await reject(`APP_LIST_${category}`, (url, opt) =>
      url.includes("/access/apps?")
        ? new Response(`!${privateText}`, { status })
        : request(url, opt),
    );
  }
  await reject("APP_DETAIL_ENVELOPE", (url, opt) =>
    url.endsWith(app.id)
      ? Response.json({ success: false, errors: [privateText] })
      : request(url, opt),
  );
  for (const [object, key, value, code] of [
    [w, "name", "other", "WORKER_METADATA"],
    [w.subdomain, "previews_enabled", true, "WORKER_PREVIEWS"],
    [app, "session_duration", "1h", "APP_LIST_SESSION"],
    [app, "auto_redirect_to_identity", false, "APP_LIST_AUTO_REDIRECT"],
    [app, "policies", [], "APP_LIST_POLICY"],
    [app.policies[0], "id", app.id, "POLICY_REFERENCE"],
    [app, "allowed_idps", [app.id], "IDP_REFERENCE"],
    [secrets[0], "name", privateText, "EXTRA_SECRET,KEY_ID_MISSING"],
  ]) {
    const old = object[key];
    object[key] = value;
    await reject(code);
    object[key] = old;
  }
  await reject("ANONYMOUS_REDIRECT", (url, opt) =>
    url.endsWith("/api/media") ? new Response(privateText) : request(url, opt),
  );
  calls.length = 0;
  assert.deepEqual(await audit(initial, request), {
    pin: env.PHOTO_BACKUP_PIN,
  });
  assert.equal(calls.length, 8);
});
test("only the single active version qualifies", async (ctx) => {
  const { env, version, deployment, audit, request } = setup(ctx);
  const first = deployment.versions[0];
  for (const versions of [
    [],
    [
      { ...first, percentage: 50 },
      { version_id: crypto.randomUUID(), percentage: 50 },
    ],
    [{ ...first, percentage: "100" }],
    [{ ...first, percentage: 90 }],
    [{ ...first, version_id: crypto.randomUUID() }],
  ]) {
    deployment.versions = versions;
    await assert.rejects(audit(env, request), { code: "ACTIVE_DEPLOYMENT" });
  }
  deployment.versions = [first];
  const bindingsBefore = version.bindings.slice(0, 2);
  version.migration_tag = "v1";
  version.bindings = [
    ...bindingsBefore,
    { name: "ACCESS_ALLOWED_EMAILS_JSON", type: "secret_text" },
    {
      name: "HOUSEHOLD",
      type: "durable_object_namespace",
      class_name: "Household",
      namespace_id: "a".repeat(32),
    },
    { name: "AUD", type: "plain_text" },
  ];

  await audit(env, request);
  for (const [path, code] of [
    ["/versions/latest", "LATEST_VERSION_FORBIDDEN"],
    ["deployments?per_page=1", "ACTIVE_DEPLOYMENT_FORBIDDEN"],
  ])
    await assert.rejects(
      audit(env, (url, opt) =>
        url.endsWith(path)
          ? new Response(null, { status: 403 })
          : request(url, opt),
      ),
      { code },
    );
});

test("diagnose simultaneous binding failures with only fixed codes and no extra requests", async (ctx) => {
  const { env, version, audit, request, calls } = setup(ctx);
  const [key, app] = version.bindings;
  delete version.migration_tag;
  const member = { name: "ACCESS_ALLOWED_EMAILS_JSON", type: "secret_text" };
  const other = { name: "unknown", type: "plain_text" };
  const marker = crypto.randomUUID();
  version.env = {};
  for (const [bindings, code] of [
    [undefined, "BINDINGS_ABSENT,ENV_FIELD"],
    [null, "BINDINGS_SHAPE,ENV_FIELD"],
    [[], "APP_KEY_MISSING,BINDINGS_EMPTY,ENV_FIELD,KEY_ID_MISSING"],
    [[key], "APP_KEY_MISSING"],
    [[app], "KEY_ID_MISSING"],
    [
      [key, app, key, app, member, member, other, other],
      "APP_KEY_DUPLICATE,KEY_ID_DUPLICATE,MEMBERS_DUPLICATE,OTHER_DUPLICATE",
    ],
    [
      [
        { ...key, type: "plain_text", text: marker },
        { ...app, type: "secret_key" },
        { ...member, type: marker },
      ],
      "APP_KEY_TYPE,KEY_ID_TEXT_FIELD,KEY_ID_TYPE,MEMBERS_TYPE",
    ],
    [
      [
        { ...key, text: null },
        { ...app, text: "" },
        { ...member, text: marker },
      ],
      "APP_KEY_TEXT_FIELD,KEY_ID_TEXT_FIELD,MEMBERS_TEXT_FIELD",
    ],
    [[key, app, null, {}, []], "BINDING_NAME,BINDING_SHAPE"],
    [
      [
        key,
        app,
        { name: marker, type: "secret_text" },
        { name: "unknown", type: "assets" },
        { name: "extra", type: marker },
      ],
      "EXTRA_SECRET,OTHER_TYPE,PLACEHOLDER_VERSION,PLACEHOLDER_BINDINGS,PLACEHOLDER_ASSETS,PLACEHOLDER_DEPLOYMENT",
    ],
    [[key, app, { name: marker, type: "secret_key" }], "OTHER_TYPE"],
  ]) {
    version.bindings = bindings;
    calls.length = 0;
    await assert.rejects(audit(env, request), (error) => {
      assert.equal(auditFailureCode(error), code);
      assert.ok(!JSON.stringify(error).includes(marker));
      return true;
    });
    assert.equal(calls.length, code.includes("PLACEHOLDER") ? 5 : 4);
  }
});

test("only the historical placeholder can pass the initial and pinned audits", async (ctx) => {
  const state = setup(ctx);
  dashboard(state);
  const { env, version, deployment, audit, request } = state;
  const manual = {
    ...env,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_ACTOR: "ttokutake",
    GITHUB_TRIGGERING_ACTOR: "ttokutake",
    PHOTO_BACKUP_MODE: "",
  };
  assert.deepEqual(
    await audit(
      { ...manual, PIN_CANDIDATE: "true", PHOTO_BACKUP_PIN: "" },
      request,
    ),
    { pin: env.PHOTO_BACKUP_PIN },
  );
  assert.deepEqual(await audit(manual, request), {});
  for (const [obj, key, value] of [
    [version, "created_on", undefined],
    [version, "created_on", "2026-12-30T11:41:09Z"],
    [deployment, "created_on", "2027-01-01T00:00:00Z"],
    [deployment, "created_on", "invalid"],
    [version, "migration_tag", "v2"],
    [version.bindings[2], "name", "other"],
    [version, "bindings", version.bindings.slice(1)],
    [
      version,
      "bindings",
      [...version.bindings, { type: "plain_text", name: "AUD" }],
    ],
    [deployment.versions[0], "percentage", 50],
    [env, "PHOTO_BACKUP_PIN", hash("other")],
  ]) {
    const old = Object.getOwnPropertyDescriptor(obj, key);
    obj[key] = value;
    await assert.rejects(audit(env, request));
    if (old) Object.defineProperty(obj, key, old);
    else delete obj[key];
  }
  await assert.rejects(
    audit(env, (url, opt) =>
      url.endsWith("/api/media") ? new Response() : request(url, opt),
    ),
  );
  await audit(env, request);
});
test("reject a different active version between read audit and publish", async (ctx) => {
  const state = setup(ctx);
  await state.authorize();
  deploy(state);
  let ran = false;
  await assert.rejects(
    state.publish(
      state.env,
      () => {
        ran = true;
      },
      state.request,
    ),
  );
  assert.equal(ran, false);
});
test("post-deploy verifies the receipt, traffic, both B2 secrets, members, DO and absence of assets", async (ctx) => {
  for (const change of [
    ({ version }) => version.bindings.push({ type: "assets", name: "ASSETS" }),
    ({ version }) => {
      version.assets = {};
    },
    ({ version }) => version.bindings.shift(),
    ({ version }) => version.bindings.splice(1, 1),
    ({ version }) => version.bindings.splice(2, 1),
    ({ version }) => version.bindings.pop(),
    ({ deployment }) => {
      deployment.versions[0].percentage = 50;
    },
    ({ version, deployment }) => {
      deployment.versions[0].version_id = version.id = crypto.randomUUID();
    },
    ({ w }) => {
      w.id = "e".repeat(32);
    },
  ]) {
    const state = await currentApp(ctx);
    await state.authorize();
    let ran = false;
    await assert.rejects(
      state.publish(
        state.env,
        () => {
          ran = true;
          const result = deploy(state);
          change(state);
          return result;
        },
        state.request,
      ),
    );
    assert.ok(ran);
  }
});

test("empty dashboard tags are distinct from applied migrations and never bypass other checks", async (ctx) => {
  const state = setup(ctx);
  dashboard(state);
  const { version, deployment, env, audit, request, calls } = state;
  version.bindings.pop();
  const manual = {
    ...env,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_ACTOR: "ttokutake",
    GITHUB_TRIGGERING_ACTOR: "ttokutake",
    PHOTO_BACKUP_MODE: "",
  };
  for (const [tag, code] of [
    [null, "PLACEHOLDER_MIGRATION_NULL"],
    ["", "PLACEHOLDER_MIGRATION_EMPTY"],
  ]) {
    version.migration_tag = tag;
    const notes = [];
    calls.length = 0;
    await assert.rejects(
      audit(
        { ...manual, PIN_CANDIDATE: "true", PHOTO_BACKUP_PIN: "" },
        request,
        (c) => notes.push(c),
      ),
      { code: "HOUSEHOLD_NAMESPACE" },
    );
    assert.deepEqual(notes, [code]);
    assert.equal(calls.length, 5);
    await assert.rejects(audit(manual, request));
    await assert.rejects(state.authorize());
  }
  for (const tag of ["v1", crypto.randomUUID(), " ", false, 0, [], {}]) {
    version.migration_tag = tag;
    await assert.rejects(audit(env, request), {
      code:
        tag === "v1"
          ? "PLACEHOLDER_MIGRATION_V1"
          : "PLACEHOLDER_MIGRATION_OTHER",
    });
  }
  version.migration_tag = "v1";
  version.bindings[2].name = crypto.randomUUID();
  version.bindings.push({ type: "plain_text", name: "AUD" });
  deployment.created_on = "invalid";
  deployment.versions[0] = { percentage: 25, version_id: crypto.randomUUID() };
  const common =
    "PLACEHOLDER_MIGRATION_V1,PLACEHOLDER_BINDINGS,PLACEHOLDER_ASSETS";
  await assert.rejects(audit(env, request), {
    code:
      common +
      ",PLACEHOLDER_DEPLOYMENT,PLACEHOLDER_TRAFFIC_PERCENT,PLACEHOLDER_TRAFFIC_VERSION",
  });
  await assert.rejects(
    audit(env, (url, opt) =>
      url.endsWith("deployments?per_page=1")
        ? new Response(null, { status: 403 })
        : request(url, opt),
    ),
    { code: `${common},ACTIVE_DEPLOYMENT_FORBIDDEN` },
  );
  version.migration_tag = null;
  deployment.versions = [];
  await assert.rejects(audit(env, request), {
    code: "PLACEHOLDER_BINDINGS,PLACEHOLDER_ASSETS,PLACEHOLDER_DEPLOYMENT,PLACEHOLDER_TRAFFIC_SHAPE",
  });
});
test("an existing SQLite export and v1 remain diagnostic only, without reading DOs or exposing upstream strings", async (ctx) => {
  const state = setup(ctx);
  dashboard(state);
  const { env, version, request, calls, audit } = state;
  const privateLabel = crypto.randomUUID();
  const binding = {
    name: "HOUSEHOLD",
    type: "durable_object_namespace",
    class_name: "Household",
    namespace_id: "a".repeat(32),
  };
  version.bindings[3] = binding;
  version.migration_tag = "v1";
  version.exports = {
    Household: { type: "durable-object", storage: "sqlite" },
  };
  version.migrations = {
    new_tag: "v1",
    steps: [{ new_sqlite_classes: ["Household"] }],
  };
  async function diagnose(expected) {
    const notes = [];
    calls.length = 0;
    await assert.rejects(
      audit(env, request, (c) => notes.push(c)),
      (error) => {
        assert.ok(auditFailureCode(error).includes("PLACEHOLDER_MIGRATION_V1"));
        assert.ok(auditFailureCode(error).includes("PLACEHOLDER_BINDINGS"));
        return true;
      },
    );
    assert.equal(calls.length, 5);
    assert.ok(
      notes.every(
        (c) => /^DIAG_[A-Z0-9_]+$/.test(c) && !c.includes(privateLabel),
      ),
    );
    for (const code of expected)
      assert.ok(notes.includes(`DIAG_${code}`), code);
  }
  await diagnose([
    "COUNT_FOUR",
    "KEY_ID_OK",
    "APP_KEY_OK",
    "HOUSEHOLD_OK",
    "ASSETS_OK",
    "MEMBERS_ABSENT",
    "DO_COUNT_ONE",
    "DO_CLASS_MATCH",
    "DO_SCRIPT_ABSENT",
    "DO_ENV_ABSENT",
    "DO_DISPATCH_ABSENT",
    "DO_NAMESPACE_PRESENT",
    "DO_EXPORTS_ONE",
    "HOUSEHOLD_SQLITE",
    "MIGRATIONS_SQLITE_V1",
    "EXTRA_ZERO",
  ]);
  version.exports.Household.storage = "legacy-kv";
  binding.class_name = privateLabel;
  binding.script_name = privateLabel;
  binding.namespace_id = privateLabel;
  version.migrations = { deleted_classes: [privateLabel] };
  version.bindings.push(
    { name: privateLabel, type: "plain_text", text: privateLabel },
    { name: "ACCESS_ALLOWED_EMAILS_JSON", type: "secret_text" },
  );
  await diagnose([
    "COUNT_SIX",
    "DO_CLASS_UNKNOWN",
    "DO_SCRIPT_UNVERIFIED",
    "DO_NAMESPACE_UNVERIFIED",
    "HOUSEHOLD_LEGACY_KV",
    "MIGRATIONS_OTHER",
    "EXTRA_ONE",
    "EXTRA_TYPE_PLAIN",
    "MEMBERS_OK",
  ]);
  delete version.exports;
  delete version.migrations;
  version.bindings.push(
    { name: crypto.randomUUID(), type: "durable_object_namespace" },
    { name: crypto.randomUUID(), type: privateLabel },
  );
  await diagnose([
    "DO_COUNT_TWO",
    "EXTRA_TYPE_DO",
    "EXTRA_TYPE_OTHER",
    "EXPORTS_UNAVAILABLE",
    "MIGRATIONS_UNAVAILABLE",
  ]);
});
function ownerAudit(env) {
  return {
    ...env,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_ACTOR: "ttokutake",
    GITHUB_TRIGGERING_ACTOR: "ttokutake",
    PHOTO_BACKUP_MODE: "",
    PHOTO_BACKUP_PIN: "",
    PIN_CANDIDATE: "true",
  };
}
test("the pinned legacy namespace must match on owner audit and protected push", async (ctx) => {
  const state = setup(ctx);
  dashboard(state);
  const { version, env, audit, request, deployment, calls } = state;
  const binding = {
    name: "HOUSEHOLD",
    type: "durable_object_namespace",
    class_name: "Household",
    namespace_id: "a".repeat(32),
  };
  version.bindings[3] = binding;
  version.migration_tag = "v1";
  const initial = ownerAudit(env);
  const result = await audit(initial, request);
  assert.deepEqual(Object.keys(result), ["pin"]);
  assert.equal(calls.length, 8);
  assert.equal(result.pin, env.PHOTO_BACKUP_PIN);
  const pinned = {
    ...initial,
    PIN_CANDIDATE: "false",
    PHOTO_BACKUP_PIN: result.pin,
  };
  assert.deepEqual(await audit(pinned, request), {});
  await state.authorize();
  assert.match(env.SCOPE, /^[a-f0-9]{64}$/);
  for (const patch of [
    { GITHUB_ACTOR: "other" },
    { PHOTO_BACKUP_MODE: "publish" },
    { GITHUB_EVENT_NAME: "schedule" },
    { GITHUB_TRIGGERING_ACTOR: "other" },
    { TRUSTED_MAIN: "" },
  ])
    await assert.rejects(audit({ ...pinned, ...patch }, request));
  for (const [object, key, value] of [
    [binding, "namespace_id", "b".repeat(32)],
    [binding, "namespace_id", ""],
    [binding, "script_name", "photo-backup"],
    [binding, "environment", "production"],
    [binding, "dispatch_namespace", null],
    [binding, "class_name", "Other"],
    [binding, "name", "OTHER"],
    [version, "migration_tag", "v2"],
    [version, "exports", { Household: { storage: "legacy-kv" } }],
    [version, "migrations", { deleted_classes: ["Household"] }],
    [
      version,
      "bindings",
      [...version.bindings, { name: "AUD", type: "plain_text" }],
    ],
    [version, "bindings", version.bindings.slice(1)],
    [version, "created_on", "2026-12-31T00:00:00Z"],
    [deployment, "created_on", "2026-12-31T00:00:00Z"],
    [deployment.versions[0], "percentage", 50],
  ]) {
    const before = Object.getOwnPropertyDescriptor(object, key);
    object[key] = value;
    await assert.rejects(audit(pinned, request));
    if (before) Object.defineProperty(object, key, before);
    else delete object[key];
  }
  await assert.rejects(
    audit(pinned, (url, opt) =>
      url.endsWith("/api/media") ? new Response() : request(url, opt),
    ),
  );
  deploy(state, true);
  assert.deepEqual(await audit(pinned, request), {});
});
test("existing app deployments omit migrations and require the same namespace before and after", async (ctx) => {
  for (const change of ["none", "before", "after"]) {
    const state = await currentApp(ctx);
    const { env, request, authorize, version, dir, publish } = state;
    await authorize();
    if (change === "before") version.bindings[3].namespace_id = "c".repeat(32);
    let ran = false;
    const task = publish(
      env,
      () => {
        const config = JSON.parse(readFileSync(join(dir, "wrangler.jsonc")));
        assert.equal(config.migrations, undefined);
        ran = true;
        const receipt = deploy(state);
        if (change === "after")
          version.bindings[3].namespace_id = "c".repeat(32);
        return receipt;
      },
      request,
    );
    if (change === "none") await task;
    else await assert.rejects(task);
    assert.equal(ran, change !== "before");
  }
});
function sqliteConfirmation(pin, namespace) {
  return hash(`["sqlite-confirmation-v1","${pin}","${namespace}"]`);
}
test("only the owner-confirmed namespace and current PIN qualify without account-wide requests", async (ctx) => {
  const state = setup(ctx);
  dashboard(state);
  const { env, request, audit, authorize, publish, calls } = state;
  const pin = env.PHOTO_BACKUP_PIN;
  const candidate = await audit(
    { ...ownerAudit(env), PHOTO_BACKUP_SQLITE_PIN: undefined },
    request,
  );
  assert.deepEqual(candidate, { pin });
  await authorize();
  for (const value of [
    undefined,
    "",
    true,
    hash("wrong"),
    sqliteConfirmation(pin, "b".repeat(32)),
    sqliteConfirmation(hash("other"), "a".repeat(32)),
    `${env.PHOTO_BACKUP_SQLITE_PIN} `,
  ]) {
    const bad = { ...env, PHOTO_BACKUP_SQLITE_PIN: value };
    for (const mode of [
      {},
      { GITHUB_EVENT_NAME: "schedule" },
      { ...ownerAudit(bad), PIN_CANDIDATE: "false", PHOTO_BACKUP_PIN: pin },
    ]) {
      calls.length = 0;
      await assert.rejects(audit({ ...bad, ...mode }, request), {
        code: "SQLITE_PIN",
      });
      assert.equal(calls.length, 5);
    }
    let ran = false;
    await assert.rejects(
      publish(
        bad,
        () => {
          ran = true;
        },
        request,
      ),
    );
    assert.equal(ran, false);
  }
});
test("missing B2 inheritance or invalid member input prevents Wrangler invocation", async (ctx) => {
  for (const field of [
    "B2_KEY_ID",
    "B2_APPLICATION_KEY",
    "ACCESS_ALLOWED_EMAILS_JSON",
  ]) {
    const state = setup(ctx);
    dashboard(state);
    await state.authorize();
    if (field === "ACCESS_ALLOWED_EMAILS_JSON")
      delete state.env.ACCESS_ALLOWED_EMAILS_JSON;
    else
      state.version.bindings = state.version.bindings.filter(
        (b) => b.name !== field,
      );
    let ran = false;
    await assert.rejects(
      state.publish(
        state.env,
        () => {
          ran = true;
        },
        state.request,
      ),
    );
    assert.equal(ran, false);
  }
});

test("only fixed diagnostics escape CLI failures and uncertain receipts", async (ctx) => {
  const secret = crypto.randomUUID();
  assert.equal(releaseCode(new Error(secret)), "INTERNAL");
  for (const [result, code] of [
    [
      {
        status: 1,
        stderr: `/workers/scripts/photo-backup/versions) failed. ${secret} [code: 10021]`,
      },
      "CLI_VERSION_API_10021",
    ],
    [
      {
        status: 1,
        stderr: `/workers/scripts/photo-backup/deployments) failed. HTTP 403 ${secret}`,
      },
      "CLI_DEPLOYMENT_HTTP_403",
    ],
    [{ status: 1, stderr: `HTTP 4031 ${secret}` }, "CLI_EXIT"],
    [{ status: 1, stderr: `${secret} [code: 10079]` }, "CLI_EXIT_API_10079"],
    [{ status: 1, stdout: `${secret} [code: 10057]` }, "CLI_EXIT_API_10057"],
    [{ status: 1, stderr: `${secret} [code: 123456789]` }, "CLI_EXIT"],
    [
      { error: Object.assign(new Error(secret), { code: "ETIMEDOUT" }) },
      "CLI_TIMEOUT",
    ],
    [{ status: 0, stdout: secret }, "CLI_RECEIPT"],
    [{ status: 0, stdout: `Current Version ID: ${secret}` }, "CLI_BINDINGS"],
  ]) {
    const state = await currentApp(ctx);
    state.calls.length = 0;
    await state.authorize();
    let calls = 0;
    await assert.rejects(
      state.publish(
        state.env,
        () => {
          calls++;
          return result;
        },
        state.request,
      ),
      (error) => releaseCode(error) === code && !error.stack.includes(secret),
    );
    assert.equal(calls, 1);
    assert.equal(state.calls.length, 14);
  }
});

test("fail closed before and after CLI without leaking provider responses", async (ctx) => {
  for (const [status, code] of [
    [403, "PRE_WORKER_HTTP_403"],
    [599, "PRE_WORKER_HTTP"],
    [503, "POST_WORKER_HTTP_503"],
    [0, "PRE_WORKER_NETWORK"],
  ]) {
    const state = await currentApp(ctx);
    state.calls.length = 0;
    await state.authorize();
    let executions = 0;
    const secret = crypto.randomUUID();
    await assert.rejects(
      state.publish(
        state.env,
        () => {
          executions++;
          return deploy(state);
        },
        async (...args) => {
          if (status === 503 && !executions) return state.request(...args);
          if (!status) throw Error(secret);
          return new Response(secret, { status });
        },
      ),
      (error) => releaseCode(error) === code && !error.stack.includes(secret),
    );
    assert.equal(executions, status === 503 ? 1 : 0);
  }
});

async function replacement(ctx, change) {
  const state = setup(ctx);
  const { env, request, audit, publish, version } = state;
  deploy(state, true);
  env.RESET_HEAD = "d".repeat(40);
  if (change === "missing head") delete env.RESET_HEAD;
  if (change === "placeholder") {
    // 以前の Dashboard 版には会員設定がない。
    dashboard(state);
    version.bindings.splice(3, 1);
  }
  const receipt = await audit(env, request);
  Object.assign(env, {
    BEFORE_ACCESS: receipt.before,
    SCOPE: receipt.scope,
    AUDIENCE: receipt.audience,
    TIME: receipt.time,
  });
  if (change === "wrong head") env.RESET_HEAD = "e".repeat(40);
  if (change === "other namespace")
    version.bindings[3].namespace_id = "e".repeat(32);
  if (change === "old pin") env.PHOTO_BACKUP_PIN = hash("other");
  let puts = 0;
  const send = async (url, opt) => {
    if (url.endsWith("/workers/services/photo-backup")) {
      if (change === "forbidden") return new Response(null, { status: 403 });
      const script = {
        migration_tag: "v1",
        deployment_id: version.id.replaceAll("-", ""),
      };
      if (change === "missing tag") delete script.migration_tag;
      if (change === "other tag") script.migration_tag = "v2";
      if (change === "other version")
        script.deployment_id = crypto.randomUUID();
      return Response.json({
        success: true,
        result: { default_environment: { script } },
      });
    }
    if (opt.method !== "PUT") return request(url, opt);
    puts++;
    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/photo-backup?excludeScript=true&bindings_inherit=strict`,
    );
    assert.equal(opt.redirect, "manual");
    assert.equal(
      opt.headers.Authorization,
      `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
    );
    const m = JSON.parse(opt.body.get("metadata"));
    assert.deepEqual(m.migrations, {
      old_tag: "v1",
      new_tag: "v2",
      steps: [
        { new_sqlite_classes: ["HouseholdV2"], deleted_classes: ["Household"] },
      ],
    });
    assert.equal(m.exports, undefined);
    assert.equal(await opt.body.get("worker.js").text(), "synthetic");
    assert.deepEqual(m.bindings, [
      ...["B2_KEY_ID", "B2_APPLICATION_KEY", "ACCESS_ALLOWED_EMAILS_JSON"].map(
        (name) => ({ type: "inherit", name }),
      ),
      ...Object.entries({
        B2_BUCKET: state.t.B2_BUCKET,
        B2_REGION: state.t.B2_REGION,
        SHARE_EPOCH: state.t.SHARE_EPOCH,
        AUD: `sha256:${env.AUDIENCE}`,
      }).map(([name, text]) => ({ name, type: "plain_text", text })),
      {
        name: "HOUSEHOLD",
        type: "durable_object_namespace",
        class_name: "HouseholdV2",
      },
    ]);
    if (change === "failed") return new Response("private", { status: 503 });
    deploy(state);
    if (change === "lost") throw Error("private");
    if (change === "reused") version.bindings[3].namespace_id = "a".repeat(32);
    if (change === "wrong storage")
      version.exports = { HouseholdV2: { storage: "legacy-kv" } };
    if (change === "split") state.deployment.versions[0].percentage = 50;
    if (change === "secret") version.bindings.shift();
    if (change === "unconfirmed") return Response.json({ success: true });
    return Response.json({
      success: true,
      result: {
        deployment_id:
          change === "hyphenated" ? version.id : version.id.replaceAll("-", ""),
      },
    });
  };
  return {
    state,
    before: receipt.before,
    run: () => publish(env, () => assert.fail("CLI"), send),
    puts: () => puts,
  };
}

test("reject reset drift before sending, never repeat even when the response is lost", async (ctx) => {
  for (const change of [
    "missing head",
    "wrong head",
    "old pin",
    "other namespace",
    "missing tag",
    "other tag",
    "other version",
    "forbidden",
    "placeholder",
  ]) {
    const task = await replacement(ctx, change);
    await assert.rejects(task.run());
    assert.equal(task.puts(), 0, change);
  }
  for (const change of [
    "failed",
    "lost",
    "unconfirmed",
    "reused",
    "wrong storage",
    "split",
    "secret",
  ]) {
    const task = await replacement(ctx, change);
    await assert.rejects(task.run(), (error) => {
      const code = releaseCode(error);
      assert.match(code, /_UNKNOWN$|_OLD_ACTIVE$|_V2_OBSERVED$/);
      if (change === "failed")
        assert.equal(code, "RESET_PUT_HTTP_503_OLD_ACTIVE");
      if (change === "lost") assert.equal(code, "RESET_PUT_V2_OBSERVED");
      return !error.stack.includes("private");
    });
    assert.equal(task.puts(), 1, change);
  }
});

test("read-only confirmation requires the exact replacement and unchanged Access, then both new pins", async (ctx) => {
  const formatted = await replacement(ctx, "hyphenated");
  assert.match(await formatted.run(), /^[0-9a-f]{64}$/);
  const task = await replacement(ctx);
  const { env, audit, request, version, app } = task.state;
  const after = await task.run();
  await assert.rejects(task.run());
  assert.equal(task.puts(), 1);
  await assert.rejects(audit(env, request), { code: "PIN" });
  const confirm = {
    ...env,
    CONFIRM_RESET: "true",
    BEFORE_ACCESS: task.before,
    AFTER_VERSION: after,
  };
  delete confirm.CLOUDFLARE_API_TOKEN;
  for (const patch of [
    { BEFORE_ACCESS: "" },
    { AFTER_VERSION: "" },
    { RESET_HEAD: "" },
    { GITHUB_RUN_ID: "124" },
  ]) {
    await assert.rejects(audit({ ...confirm, ...patch }, request));
  }
  for (const [obj, key, bad] of [
    [app, "aud", hash("other")],
    [version.bindings[3], "namespace_id", "f".repeat(32)],
  ]) {
    const old = obj[key];
    obj[key] = bad;
    await assert.rejects(audit(confirm, request));
    obj[key] = old;
  }
  await assert.rejects(audit(ownerAudit(env), request));
  const candidates = await audit(confirm, request);
  assert.equal(candidates.pin, task.state.expectedPin(false));
  assert.deepEqual(Object.keys(candidates), ["pin", "sqlite"]);
  assert.match(candidates.pin, /^[0-9a-f]{64}$/);
  assert.equal(
    candidates.sqlite,
    sqliteConfirmation(candidates.pin, "b".repeat(32)),
  );
  const next = { ...env, RESET_HEAD: "", PHOTO_BACKUP_PIN: candidates.pin };
  await assert.rejects(audit(next, request), { code: "SQLITE_PIN" });
  next.PHOTO_BACKUP_SQLITE_PIN = candidates.sqlite;
  const result = await audit(next, request);
  assert.match(result.scope, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    await audit(
      {
        ...ownerAudit(next),
        PIN_CANDIDATE: "false",
        PHOTO_BACKUP_PIN: next.PHOTO_BACKUP_PIN,
      },
      request,
    ),
    {},
  );
});
