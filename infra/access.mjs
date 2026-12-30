import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import { storage, uuid } from "../server/config.ts";

import trusted from "./trust.json" with { type: "json" };

export function check(ok) {
  if (!ok) throw Error("Production guard failed");
}
export const hash = (data) => createHash("sha256").update(data).digest("hex");
const hex = (value, size) =>
  typeof value === "string" &&
  value.length === size &&
  /^[a-f0-9]+$/.test(value);
export const token = (value) =>
  typeof value === "string" && /^[!-~]{20,1024}$/.test(value);
const one = (values) =>
  Array.isArray(values) && values.length === 1 ? values[0] : undefined;

function settings(env) {
  const t = JSON.parse(env.PHOTO_BACKUP_TARGET);
  check(
    hex(env.CLOUDFLARE_ACCOUNT_ID, 32) &&
      equal(Object.keys(t).sort(), [
        "B2_BUCKET",
        "B2_REGION",
        "SHARE_EPOCH",
        ...(Object.hasOwn(t, "app") ? ["app"] : []),
        ...(Object.hasOwn(t, "host") ? ["host"] : []),
      ]) &&
      (t.app === undefined ||
        (typeof t.app === "string" && uuid.test(t.app))) &&
      typeof t.SHARE_EPOCH === "string" &&
      uuid.test(t.SHARE_EPOCH) &&
      (t.host === undefined || typeof t.host === "string") &&
      storage(t.B2_BUCKET, t.B2_REGION),
  );
  return t;
}
export function target(env) {
  check(hex(env.PHOTO_BACKUP_PIN, 64));
  return settings(env);
}
export function scope(env, audience, time, worker) {
  check(
    hex(env.MANIFEST, 64) &&
      hex(audience, 64) &&
      hex(env.GITHUB_SHA, 40) &&
      env.TRUSTED_MAIN === env.GITHUB_SHA &&
      /^\d+$/.test(env.GITHUB_RUN_ID),
  );
  return hash(
    JSON.stringify([
      env.GITHUB_RUN_ID,
      env.GITHUB_SHA,
      env.CLOUDFLARE_ACCOUNT_ID,
      target(env),
      worker,
      env.PHOTO_BACKUP_PIN,
      env.MANIFEST,
      audience,
      time,
    ]),
  );
}
const options = () => ({
  redirect: "manual",
  credentials: "omit",
  cache: "no-store",
  signal: AbortSignal.timeout(10000),
});
export async function login(host, request) {
  for (const path of ["/", "/api/media", "/api/uploads"]) {
    const response = await request(`https://${host}${path}`, options());
    await response.body?.cancel();
    const url = new URL(response.headers.get("location"));
    check(
      !response.redirected &&
        [302, 303, 307, 308].includes(response.status) &&
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.port &&
        /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(url.hostname) &&
        url.pathname.startsWith("/cdn-cgi/access/login/"),
    );
  }
}
// The token must see exactly one app. Never search through a wider scope.
async function singleApp(get) {
  async function page(number, count) {
    const { result, result_info: info = {} } = await get(
      `access/apps?page=${number}&per_page=50`,
    );
    check(
      Array.isArray(result) &&
        result.length === count &&
        info &&
        typeof info === "object" &&
        !Array.isArray(info) &&
        Object.keys(info).every((k) =>
          ["page", "per_page", "count", "total_count", "total_pages"].includes(
            k,
          ),
        ) &&
        (info.page === undefined || info.page === number) &&
        (info.per_page === undefined || info.per_page === 50) &&
        (info.count === undefined || info.count === count) &&
        (info.total_count === undefined || info.total_count === 1) &&
        (info.total_pages === undefined || info.total_pages === 1),
    );
    return { app: result[0], total: info.total_count };
  }
  const { app, total } = await page(1, 1);
  if (total === undefined) await page(2, 0);
  return app;
}
export function reader(env, key, request) {
  check(token(key) && hex(env.CLOUDFLARE_ACCOUNT_ID, 32));
  return async function get(path) {
    const res = await request(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/${path}`,
      { ...options(), headers: { Authorization: `Bearer ${key}` } },
    );
    check(res.status === 200 && !res.redirected);
    const body = await res.json();
    check(body.success === true);
    return body;
  };
}
export async function workerMetadata(get, t, trust = trusted) {
  const { result: w } = await get("workers/workers/photo-backup");
  const url = w.subdomain.url;
  const host = new URL(url).hostname;
  const origin = `https://${host}`;
  check(
    w.name === "photo-backup" &&
      hex(w.id, 32) &&
      w.subdomain.enabled === true &&
      w.subdomain.previews_enabled === false &&
      [origin, `${origin}/`].includes(url) &&
      /^photo-backup\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/.test(
        host,
      ) &&
      (t.host === undefined || t.host === host) &&
      hash(host.replace(/^photo-backup\./, "shared-shopping-list.")) ===
        trust.hostHash,
  );
  return { id: w.id, host };
}
function week(value) {
  const match =
    typeof value === "string" &&
    /^(?:(\d{1,3})h)?(?:(\d{1,5})m)?(?:(\d{1,7})s)?$/.exec(value);
  return (
    match &&
    Number(match[1] || 0) * 3600 +
      Number(match[2] || 0) * 60 +
      Number(match[3] || 0) ===
      168 * 3600
  );
}
export async function audit(env, request = fetch, trust = trusted) {
  if (env.GITHUB_EVENT_NAME === "schedule")
    check(env.PHOTO_BACKUP_MODE === "publish" && hex(env.PHOTO_BACKUP_PIN, 64));
  const initial = env.PIN_CANDIDATE === "true";
  if (initial)
    check(
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
        env.GITHUB_ACTOR === "ttokutake" &&
        env.GITHUB_TRIGGERING_ACTOR === "ttokutake" &&
        env.PHOTO_BACKUP_MODE === "" &&
        env.PHOTO_BACKUP_PIN === "" &&
        hex(env.GITHUB_SHA, 40) &&
        env.TRUSTED_MAIN === env.GITHUB_SHA,
    );
  const t = initial ? settings(env) : target(env);
  const get = reader(env, env.CLOUDFLARE_READ_TOKEN, request);
  const w = await workerMetadata(get, t, trust);
  function bindingOf(app) {
    const dest = one(app.destinations);
    const link = one(app.policies);
    const google = one(app.allowed_idps);
    const binding = { type: "worker", worker_id: w.id };
    check(
      typeof app.id === "string" &&
        uuid.test(app.id) &&
        (t.app === undefined || t.app === app.id) &&
        app.type === "self_hosted" &&
        app.auto_redirect_to_identity === true &&
        week(app.session_duration) &&
        (app.aud === undefined || hex(app.aud, 64)) &&
        !Object.hasOwn(app, "domain") &&
        (app.self_hosted_domains === undefined ||
          equal(app.self_hosted_domains, [w.host])) &&
        (equal(dest, binding) || equal(dest, { ...binding, uri: w.host })) &&
        typeof google === "string" &&
        uuid.test(google) &&
        app.read_service_tokens_from_header === undefined &&
        [undefined, false].includes(app.allow_authenticate_via_warp) &&
        [undefined, false].includes(app.options_preflight_bypass) &&
        typeof link?.id === "string" &&
        uuid.test(link.id) &&
        link.precedence === 1 &&
        [undefined, true].includes(link.reusable) &&
        [undefined, "allow"].includes(link.decision),
    );
    return { google, link };
  }
  const listed = await singleApp(get);
  const first = bindingOf(listed);
  const { result: app } = await get(`access/apps/${listed.id}`);
  const { google, link } = bindingOf(app);
  check(
    app.id === listed.id &&
      typeof app.name === "string" &&
      app.name.length > 0 &&
      app.name === listed.name &&
      app.session_duration === listed.session_duration &&
      equal(app.destinations, listed.destinations) &&
      first.google === google &&
      first.link.id === link.id &&
      hex(app.aud, 64) &&
      (listed.aud === undefined || listed.aud === app.aud),
  );
  // Match the shared policy reference and Google IdP even on the first run.
  check(
    hash(
      JSON.stringify(["access-policy-v1", env.CLOUDFLARE_ACCOUNT_ID, link.id]),
    ) === trust.policyTag &&
      hash(
        JSON.stringify([
          "basketball-news/access/google-selector/v1",
          env.CLOUDFLARE_ACCOUNT_ID,
          google,
        ]),
      ) === trust.googleSelector,
  );
  // Only the digest crosses the initial, manual review boundary.
  const pin = hash(
    JSON.stringify([
      "photo-backup-v1",
      env.CLOUDFLARE_ACCOUNT_ID,
      w.host,
      w.id,
      app.id,
      app.aud,
      link.id,
      google,
    ]),
  );
  check(initial || pin === env.PHOTO_BACKUP_PIN);
  const { result: secrets } = await get("workers/scripts/photo-backup/secrets");
  check(
    Array.isArray(secrets) &&
      ["B2_KEY_ID", "B2_APPLICATION_KEY"].every((name) =>
        secrets.some((s) => s.name === name && s.type === "secret_text"),
      ) &&
      secrets.every((s) =>
        [
          "B2_KEY_ID",
          "B2_APPLICATION_KEY",
          "ACCESS_ALLOWED_EMAILS_JSON",
        ].includes(s.name),
      ),
  );
  await login(w.host, request);
  if (initial) return { pin };
  if (["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME))
    return {};
  const audience = hash(app.aud);
  const time = String(Date.now());
  return { audience, time, scope: scope(env, audience, time, w) };
}
if (import.meta.main) {
  try {
    const env = process.env;
    const receipt = await audit(env);
    if (receipt.pin) console.log(`PHOTO_BACKUP_PIN=${receipt.pin}`);
    else
      for (const [key, value] of Object.entries(receipt))
        appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
    console.log(
      "Worker, Access binding, B2 secret names and anonymous login confirmed",
    );
  } catch {
    console.error("Access audit failed. No release authorized.");
    process.exitCode = 1;
  }
}
