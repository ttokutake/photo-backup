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
export function reader(env, key, request, progress = {}) {
  check(token(key) && hex(env.CLOUDFLARE_ACCOUNT_ID, 32));
  return async function get(path) {
    progress.api = "_NETWORK";
    const res = await request(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/${path}`,
      { ...options(), headers: { Authorization: `Bearer ${key}` } },
    );
    progress.api =
      new Map([
        [401, "_UNAUTHORIZED"],
        [403, "_FORBIDDEN"],
        [404, "_NOT_FOUND"],
        [429, "_RATE_LIMIT"],
      ]).get(res.status) ?? "_HTTP";
    check(res.status === 200 && !res.redirected);
    progress.api = "_ENVELOPE";
    const body = await res.json();
    check(body.success === true);
    progress.api = "";
    return body;
  };
}
export async function workerMetadata(get, t, trust = trusted, progress = {}) {
  const { result: w } = await get("workers/workers/photo-backup");
  const url = w.subdomain.url;
  const host = new URL(url).hostname;
  const origin = `https://${host}`;
  check(
    w.name === "photo-backup" && hex(w.id, 32) && w.subdomain.enabled === true,
  );
  progress.stage = "WORKER_PREVIEWS";
  check(w.subdomain.previews_enabled === false);
  progress.stage = "WORKER_HOST";
  check(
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
// Report all mismatches in one pass. Never use upstream strings as labels,
// inspect secret values, or substitute the env map for the bindings array.
function bindingFailures(version) {
  const failures = new Set();
  const labels = new Map([
    ["B2_KEY_ID", "KEY_ID"],
    ["B2_APPLICATION_KEY", "APP_KEY"],
    ["ACCESS_ALLOWED_EMAILS_JSON", "MEMBERS"],
  ]);
  const seen = new Set();
  const rows = version.bindings;
  if (!Array.isArray(rows)) {
    failures.add(
      Object.hasOwn(version, "bindings") ? "BINDINGS_SHAPE" : "BINDINGS_ABSENT",
    );
  } else {
    if (!rows.length) failures.add("BINDINGS_EMPTY");
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        failures.add("BINDING_SHAPE");
        continue;
      }
      const { name, type } = row;
      if (typeof name !== "string" || !name) {
        failures.add("BINDING_NAME");
        continue;
      }
      const label = labels.get(name);
      if (seen.has(name)) failures.add(`${label ?? "OTHER"}_DUPLICATE`);
      seen.add(name);
      if (label) {
        if (type !== "secret_text") failures.add(`${label}_TYPE`);
        if (Object.hasOwn(row, "text")) failures.add(`${label}_TEXT_FIELD`);
      } else if (type === "secret_text") failures.add("EXTRA_SECRET");
      else if (type === "assets") failures.add("ASSETS_BINDING");
      else if (!["plain_text", "durable_object_namespace"].includes(type))
        failures.add("OTHER_TYPE");
    }
    if (!seen.has("B2_KEY_ID")) failures.add("KEY_ID_MISSING");
    if (!seen.has("B2_APPLICATION_KEY")) failures.add("APP_KEY_MISSING");
  }
  if (
    failures.size &&
    (!Array.isArray(rows) || !rows.length) &&
    Object.hasOwn(version, "env")
  )
    failures.add("ENV_FIELD");
  return [...failures].sort();
}
// Diagnostics only. Never infer that a namespace is safe to adopt from a
// matching tag, binding, or even a SQLite export. Do not request its data.
function describePlaceholder(version, note) {
  const rows = version.bindings;
  const counts = [
    "ZERO",
    "ONE",
    "TWO",
    "THREE",
    "FOUR",
    "FIVE",
    "SIX",
    "SEVEN",
    "EIGHT",
  ];
  const count = (n) => counts[n] ?? "MANY";
  note(`COUNT_${count(rows.length)}`);
  const expected = new Map([
    ["B2_KEY_ID", ["KEY_ID", "secret_text"]],
    ["B2_APPLICATION_KEY", ["APP_KEY", "secret_text"]],
    ["ASSETS", ["ASSETS", "assets"]],
    ["HOUSEHOLD", ["HOUSEHOLD", "durable_object_namespace"]],
    ["ACCESS_ALLOWED_EMAILS_JSON", ["MEMBERS", "secret_text"]],
    ["AUD", ["AUD", "plain_text"]],
    ["B2_BUCKET", ["BUCKET", "plain_text"]],
    ["B2_REGION", ["REGION", "plain_text"]],
    ["SHARE_EPOCH", ["EPOCH", "plain_text"]],
  ]);
  for (const [name, [label, type]] of expected) {
    const matches = rows.filter((b) => b?.name === name);
    const status = !matches.length
      ? "ABSENT"
      : matches.length !== 1
        ? "DUPLICATE"
        : matches[0].type === type
          ? "OK"
          : "TYPE";
    note(`${label}_${status}`);
  }
  const other = rows.filter((b) => !expected.has(b?.name));
  note(`EXTRA_${count(other.length)}`);
  const kinds = new Map([
    ["durable_object_namespace", "DO"],
    ["plain_text", "PLAIN"],
    ["secret_text", "SECRET"],
    ["assets", "ASSETS"],
  ]);
  for (const kind of new Set(other.map((b) => kinds.get(b?.type) ?? "OTHER")))
    note(`EXTRA_TYPE_${kind}`);
  const objects = rows.filter((b) => b?.type === "durable_object_namespace");
  note(`DO_COUNT_${count(objects.length)}`);
  const binding = one(objects);
  if (binding) {
    note(
      binding.class_name === "Household"
        ? "DO_CLASS_MATCH"
        : "DO_CLASS_UNKNOWN",
    );
    // Distinguish absent legacy fields from explicit cross-Worker references.
    const field = (value) =>
      value === undefined
        ? "ABSENT"
        : value === null
          ? "NULL"
          : value === ""
            ? "EMPTY"
            : "UNVERIFIED";
    note(
      binding.script_name === "photo-backup"
        ? "DO_SCRIPT_SELF"
        : `DO_SCRIPT_${field(binding.script_name)}`,
    );
    note(
      binding.environment === "production"
        ? "DO_ENV_PRODUCTION"
        : `DO_ENV_${field(binding.environment)}`,
    );
    note(`DO_DISPATCH_${field(binding.dispatch_namespace)}`);
    note(
      hex(binding.namespace_id, 32)
        ? "DO_NAMESPACE_PRESENT"
        : `DO_NAMESPACE_${field(binding.namespace_id)}`,
    );
  }
  const exports = version.exports;
  if (!exports || typeof exports !== "object" || Array.isArray(exports))
    note("EXPORTS_UNAVAILABLE");
  else {
    const live = Object.values(exports).filter(
      (e) => e?.type === "durable-object",
    );
    note(`DO_EXPORTS_${count(live.length)}`);
    const entry = exports.Household;
    if (entry?.type !== "durable-object") note("HOUSEHOLD_EXPORT_ABSENT");
    else if (![undefined, "created"].includes(entry.state))
      note("HOUSEHOLD_EXPORT_STATE");
    else
      note(
        entry.storage === "sqlite"
          ? "HOUSEHOLD_SQLITE"
          : entry.storage === "legacy-kv"
            ? "HOUSEHOLD_LEGACY_KV"
            : "HOUSEHOLD_STORAGE_UNKNOWN",
      );
  }
  const migration = version.migrations;
  if (migration == null) note("MIGRATIONS_UNAVAILABLE");
  else {
    const step = { new_sqlite_classes: ["Household"] };
    const exact =
      equal(migration, { new_tag: "v1", ...step }) ||
      equal(migration, { new_tag: "v1", steps: [step] });
    note(exact ? "MIGRATIONS_SQLITE_V1" : "MIGRATIONS_OTHER");
  }
}
function predatesAudit(value) {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) &&
    Date.parse(value) < Date.parse("2026-12-30T11:41:09Z")
  );
}
// A binding identifies a namespace, not its storage backend or contents.
function localHousehold(version) {
  if (version.migration_tag !== "v1" || !Array.isArray(version.bindings))
    return;
  const binding = one(
    version.bindings.filter((b) => b?.type === "durable_object_namespace"),
  );
  if (
    binding?.name === "HOUSEHOLD" &&
    binding.class_name === "Household" &&
    hex(binding.namespace_id, 32) &&
    ["script_name", "environment", "dispatch_namespace"].every(
      (key) => !Object.hasOwn(binding, key),
    )
  )
    return binding.namespace_id;
}
// The account endpoint has no namespace-id filter. Use only the scoped
// read credential. Keep only IDs during pagination to reject duplicates.
async function verifySqlite(get, namespace, progress) {
  const limit = 20;
  const seen = new Set();
  let matched = false;
  let total;
  for (let page = 1; page <= 5; page++) {
    progress.stage = "NAMESPACE_LIST";
    const { result: rows, result_info: info = {} } = await get(
      `workers/durable_objects/namespaces?page=${page}&per_page=${limit}`,
    );
    progress.stage = "NAMESPACE_PAGE";
    check(
      Array.isArray(rows) &&
        rows.length <= limit &&
        info &&
        typeof info === "object" &&
        !Array.isArray(info) &&
        Object.keys(info).every((key) =>
          ["page", "per_page", "count", "total_count", "total_pages"].includes(
            key,
          ),
        ) &&
        (info.page === undefined || info.page === page) &&
        (info.per_page === undefined || info.per_page === limit) &&
        (info.count === undefined || info.count === rows.length),
    );
    if (page === 1) total = info.total_count;
    check(
      info.total_count === total &&
        (total === undefined ||
          (Number.isSafeInteger(total) && total > 0 && total <= limit * 5)),
    );
    if (info.total_pages !== undefined)
      check(
        total !== undefined && info.total_pages === Math.ceil(total / limit),
      );
    for (const row of rows) {
      check(
        hex(row?.id, 32) &&
          !seen.has(row.id) &&
          typeof row.script === "string" &&
          row.script &&
          typeof row.class === "string" &&
          row.class,
      );
      seen.add(row.id);
      if (
        row.id === namespace ||
        (row.script === "photo-backup" && row.class === "Household")
      ) {
        progress.stage = "NAMESPACE_IDENTITY";
        check(
          !matched &&
            row.id === namespace &&
            row.script === "photo-backup" &&
            row.class === "Household",
        );
        progress.stage = "NAMESPACE_SQLITE";
        check(row.use_sqlite === true);
        matched = true;
        progress.stage = "NAMESPACE_PAGE";
      }
    }
    if (total !== undefined) check(seen.size <= total);
    if (total === undefined ? rows.length === 0 : seen.size === total) {
      progress.stage = "NAMESPACE_MISSING";
      check(matched);
      return;
    }
    check(total === undefined || rows.length === limit);
  }
  progress.stage = "NAMESPACE_LIMIT";
  check(false);
}
export async function activeVersion(get, progress = {}, receipt) {
  progress.stage = "LATEST_VERSION";
  const { result: version } = await get(
    "workers/workers/photo-backup/versions/latest",
  );
  check(typeof version.id === "string" && uuid.test(version.id));
  progress.stage = "BINDINGS";
  const failures = bindingFailures(version);
  // Only the dashboard placeholder observed before audit run 52742513690
  // may have assets. Both timestamps are server-assigned. A new upload or
  // a rollback creates a new version or deployment and cannot qualify.
  const namespace = localHousehold(version);
  const placeholder = failures.includes("ASSETS_BINDING");
  if (placeholder) {
    progress.stage = "PLACEHOLDER";
    check(!receipt);
    failures.splice(failures.indexOf("ASSETS_BINDING"), 1);
    if (!predatesAudit(version.created_on))
      failures.push("PLACEHOLDER_VERSION");
    // Wrangler starts with no old tag for an omitted, null or empty tag.
    // Never coerce other types or trim an existing migration identifier.
    // Eligibility is checked again against the pinned namespace and SQLite
    // metadata before a release receipt can be issued.
    const legacy =
      namespace &&
      version.bindings.length === 4 &&
      version.exports == null &&
      version.migrations == null;
    if (!legacy && Object.hasOwn(version, "migration_tag")) {
      const tag = version.migration_tag;
      if (tag === null) progress.note?.("PLACEHOLDER_MIGRATION_NULL");
      else if (tag === "") progress.note?.("PLACEHOLDER_MIGRATION_EMPTY");
      else
        failures.push(
          tag === "v1"
            ? "PLACEHOLDER_MIGRATION_V1"
            : "PLACEHOLDER_MIGRATION_OTHER",
        );
    }
    if (!legacy && version.bindings.length !== 3)
      failures.push("PLACEHOLDER_BINDINGS");
    if (
      !version.bindings.some((b) => b?.type === "assets" && b.name === "ASSETS")
    )
      failures.push("PLACEHOLDER_ASSETS");
    if (failures.length && progress.note)
      describePlaceholder(version, (code) => progress.note(`DIAG_${code}`));
    progress.pending = failures;
  } else {
    if (failures.length) progress.stage = failures.join(",");
    check(failures.length === 0);
    progress.stage = "ASSETS_CONFIG";
    check(!Object.hasOwn(version, "assets"));
  }
  if (receipt) {
    progress.stage = "RELEASE_BINDINGS";
    check(
      version.id === receipt &&
        version.bindings.some(
          (b) =>
            b.name === "ACCESS_ALLOWED_EMAILS_JSON" && b.type === "secret_text",
        ) &&
        version.bindings.some(
          (b) =>
            b.name === "HOUSEHOLD" &&
            b.type === "durable_object_namespace" &&
            b.class_name === "Household",
        ),
    );
  }
  // The latest upload may be staged or rolled back. The first deployment
  // is the one serving traffic. Require a single version at 100%.
  progress.stage = "ACTIVE_DEPLOYMENT";
  const { result } = await get(
    "workers/scripts/photo-backup/deployments?per_page=1",
  );
  const deployment = one(result?.deployments);
  const active = one(deployment?.versions);
  if (placeholder) {
    if (!predatesAudit(deployment?.created_on))
      failures.push("PLACEHOLDER_DEPLOYMENT");
    if (!active) failures.push("PLACEHOLDER_TRAFFIC_SHAPE");
    else {
      if (active.percentage !== 100)
        failures.push("PLACEHOLDER_TRAFFIC_PERCENT");
      if (active.version_id !== version.id)
        failures.push("PLACEHOLDER_TRAFFIC_VERSION");
    }
    progress.pending = [];
    if (failures.length) progress.stage = failures.join(",");
    check(failures.length === 0);
  } else check(active?.percentage === 100 && active.version_id === version.id);
  progress.stage = "HOUSEHOLD_NAMESPACE";
  check(namespace);
  return { id: version.id, namespace };
}
// Only local literals reach the public log. Discard even the message and
// cause of transport and parsing errors, which can contain private data.
class AuditFailure extends Error {
  constructor(code) {
    super("Audit rejected");
    this.code = code;
  }
}
export function auditFailureCode(error) {
  return error instanceof AuditFailure ? error.code : "INTERNAL";
}
export async function audit(env, request = fetch, trust = trusted, note) {
  const progress = { stage: "INPUT", api: "", pending: [], note };
  try {
    return await inspect(env, request, trust, progress);
  } catch {
    throw new AuditFailure(
      [...progress.pending, progress.stage + progress.api].join(","),
    );
  }
}
async function inspect(env, request, trust, progress) {
  if (env.GITHUB_EVENT_NAME === "schedule")
    check(env.PHOTO_BACKUP_MODE === "publish" && hex(env.PHOTO_BACKUP_PIN, 64));
  const initial = env.PIN_CANDIDATE === "true";
  const manual =
    env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
    env.PHOTO_BACKUP_MODE === "" &&
    env.GITHUB_ACTOR === "ttokutake" &&
    env.GITHUB_TRIGGERING_ACTOR === "ttokutake" &&
    hex(env.GITHUB_SHA, 40) &&
    env.TRUSTED_MAIN === env.GITHUB_SHA;
  if (initial) check(manual && env.PHOTO_BACKUP_PIN === "");
  else
    check(
      manual ||
        (["push", "schedule"].includes(env.GITHUB_EVENT_NAME) &&
          env.PHOTO_BACKUP_MODE === "publish"),
    );
  progress.stage = "TARGET";
  const t = initial ? settings(env) : target(env);
  progress.stage = "READ_TOKEN";
  const get = reader(env, env.CLOUDFLARE_READ_TOKEN, request, progress);
  progress.stage = "WORKER_METADATA";
  const w = await workerMetadata(get, t, trust, progress);
  function bindingOf(app) {
    const source = progress.stage;
    const dest = one(app.destinations);
    const link = one(app.policies);
    const google = one(app.allowed_idps);
    const binding = { type: "worker", worker_id: w.id };
    check(
      typeof app.id === "string" &&
        uuid.test(app.id) &&
        (t.app === undefined || t.app === app.id) &&
        app.type === "self_hosted",
    );
    progress.stage = `${source}_AUTO_REDIRECT`;
    check(app.auto_redirect_to_identity === true);
    progress.stage = `${source}_SESSION`;
    check(week(app.session_duration));
    progress.stage = `${source}_DESTINATION`;
    check(
      (app.aud === undefined || hex(app.aud, 64)) &&
        !Object.hasOwn(app, "domain") &&
        (app.self_hosted_domains === undefined ||
          equal(app.self_hosted_domains, [w.host])) &&
        (equal(dest, binding) || equal(dest, { ...binding, uri: w.host })),
    );
    progress.stage = `${source}_IDP`;
    check(typeof google === "string" && uuid.test(google));
    progress.stage = `${source}_BYPASS`;
    check(
      app.read_service_tokens_from_header === undefined &&
        [undefined, false].includes(app.allow_authenticate_via_warp) &&
        [undefined, false].includes(app.options_preflight_bypass),
    );
    progress.stage = `${source}_POLICY`;
    check(
      typeof link?.id === "string" &&
        uuid.test(link.id) &&
        link.precedence === 1 &&
        [undefined, true].includes(link.reusable) &&
        [undefined, "allow"].includes(link.decision),
    );
    return { google, link };
  }
  progress.stage = "APP_LIST";
  const listed = await singleApp(get);
  const first = bindingOf(listed);
  progress.stage = "APP_DETAIL";
  const { result: app } = await get(`access/apps/${listed.id}`);
  const { google, link } = bindingOf(app);
  progress.stage = "APP_CONSISTENCY";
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
  progress.stage = "POLICY_REFERENCE";
  check(
    hash(
      JSON.stringify(["access-policy-v1", env.CLOUDFLARE_ACCOUNT_ID, link.id]),
    ) === trust.policyTag,
  );
  progress.stage = "IDP_REFERENCE";
  check(
    hash(
      JSON.stringify([
        "basketball-news/access/google-selector/v1",
        env.CLOUDFLARE_ACCOUNT_ID,
        google,
      ]),
    ) === trust.googleSelector,
  );
  const active = await activeVersion(get, progress);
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
      ...(active.namespace ? ["Household", "v1", active.namespace] : []),
    ]),
  );
  progress.stage = "PIN";
  check(initial || pin === env.PHOTO_BACKUP_PIN);

  await verifySqlite(get, active.namespace, progress);
  progress.stage = "ANONYMOUS_REDIRECT";
  await login(w.host, request);
  progress.stage = "RECEIPT";
  if (initial) return { pin };
  if (["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME))
    return {};
  const audience = hash(app.aud);
  const time = String(Date.now());
  return {
    audience,
    time,
    scope: scope(env, audience, time, { ...w, active }),
  };
}
if (import.meta.main) {
  try {
    const env = process.env;
    const receipt = await audit(env, fetch, trusted, (code) =>
      console.log(`ACCESS_AUDIT_${code}`),
    );
    if (receipt.pin) console.log(`PHOTO_BACKUP_PIN=${receipt.pin}`);
    else
      for (const [key, value] of Object.entries(receipt))
        appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
    console.log(
      "Worker, Access binding, SQLite namespace, B2 secret names and anonymous login confirmed",
    );
  } catch (error) {
    for (const code of auditFailureCode(error).split(","))
      console.error(`ACCESS_AUDIT_${code}`);
    process.exitCode = 1;
  }
}
