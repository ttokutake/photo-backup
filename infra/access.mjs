import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import { storage, uuid } from "../server/config.ts";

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

export function target(env) {
  const t = JSON.parse(env.PHOTO_BACKUP_TARGET);
  check(
    hex(env.CLOUDFLARE_ACCOUNT_ID, 32) &&
      hex(t.worker, 32) &&
      [t.app, t.policy, t.idp, t.SHARE_EPOCH].every(
        (v) => typeof v === "string" && uuid.test(v),
      ) &&
      typeof t.host === "string" &&
      /^photo-backup\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/.test(
        t.host,
      ) &&
      storage(t.B2_BUCKET, t.B2_REGION),
  );
  return t;
}
export function scope(env, audience, time) {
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
export async function audit(env, request = fetch) {
  const t = target(env);
  const key = env.CLOUDFLARE_READ_TOKEN;
  check(token(key));
  async function get(path) {
    const res = await request(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/${path}`,
      { ...options(), headers: { Authorization: `Bearer ${key}` } },
    );
    check(res.status === 200 && !res.redirected);
    const body = await res.json();
    check(body.success === true);
    return body.result;
  }
  const w = await get("workers/workers/photo-backup");
  const origin = `https://${t.host}`;
  check(
    w.name === "photo-backup" &&
      w.id === t.worker &&
      w.subdomain.enabled === true &&
      w.subdomain.previews_enabled === false &&
      [origin, `${origin}/`].includes(w.subdomain.url),
  );
  const app = await get(`access/apps/${t.app}`);
  const dest = one(app.destinations);
  const link = one(app.policies);
  const binding = { type: "worker", worker_id: t.worker };
  check(
    app.id === t.app &&
      app.type === "self_hosted" &&
      hex(app.aud, 64) &&
      !Object.hasOwn(app, "domain") &&
      (app.self_hosted_domains === undefined ||
        equal(app.self_hosted_domains, [t.host])) &&
      (equal(dest, binding) || equal(dest, { ...binding, uri: t.host })) &&
      equal(app.allowed_idps, [t.idp]) &&
      app.read_service_tokens_from_header === undefined &&
      [undefined, false].includes(app.allow_authenticate_via_warp) &&
      [undefined, false].includes(app.options_preflight_bypass) &&
      link?.id === t.policy &&
      link.precedence === 1 &&
      [undefined, true].includes(link.reusable) &&
      [undefined, "allow"].includes(link.decision),
  );
  const secrets = await get("workers/scripts/photo-backup/secrets");
  check(
    Array.isArray(secrets) &&
      ["B2_KEY_ID", "B2_APPLICATION_KEY"].every((name) =>
        secrets.some((s) => s.name === name && s.type === "secret_text"),
      ) &&
      secrets.every((s) =>
        ["B2_KEY_ID", "B2_APPLICATION_KEY", "MEMBERS"].includes(s.name),
      ),
  );
  await login(t.host, request);
  const audience = hash(app.aud);
  const time = String(Date.now());
  return { audience, time, scope: scope(env, audience, time) };
}
if (import.meta.main) {
  try {
    const env = process.env;
    if (env.GITHUB_EVENT_NAME === "workflow_dispatch")
      env.MANIFEST = hash("audit-only");
    const receipt = await audit(env);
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
