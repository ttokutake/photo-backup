import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { allowedEmails } from "../server/config.ts";
import {
  activeVersion,
  check,
  hash,
  login,
  reader,
  scope,
  target,
  token,
  workerMetadata,
} from "./access.mjs";

function config(dir) {
  const c = JSON.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
  check(
    /^\d{4}-\d{2}-\d{2}$/.test(c.compatibility_date) &&
      equal(c, {
        name: "photo-backup",
        main: "server/worker.ts",
        compatibility_date: c.compatibility_date,
        workers_dev: false,
        preview_urls: false,
        durable_objects: {
          bindings: [{ name: "HOUSEHOLD", class_name: "HouseholdV2" }],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["Household"] },
          {
            tag: "v2",
            new_sqlite_classes: ["HouseholdV2"],
          },
        ],
      }),
  );
  return c;
}
export function manifest(dir, isolated = false) {
  const list = (name) => {
    const p = join(dir, name);
    check(lstatSync(p).isDirectory());
    return readdirSync(p).sort();
  };
  if (isolated) {
    check(
      equal(list("."), ["bundle", "wrangler.jsonc"]) &&
        equal(list("bundle"), ["worker.js"]),
    );
  }
  const files = ["bundle/worker.js", "wrangler.jsonc"];
  const digest = hash(
    JSON.stringify(
      files.map((name) => {
        const path = join(dir, name);
        check(lstatSync(path).isFile());
        return [name, hash(readFileSync(path))];
      }),
    ),
  );
  config(dir);
  return digest;
}
// Never forward CLI output, thrown messages, API bodies or unknown error codes.
function cliFailure(result) {
  if (result.error?.code === "ETIMEDOUT") return "CLI_TIMEOUT";
  if (result.error || result.signal) return "CLI_PROCESS";
  for (const code of ["10079", "10057", "10021", "10092", "10000", "9109"]) {
    const marker = `[code: ${code}]`;
    if (result.stderr?.includes(marker) || result.stdout?.includes(marker))
      return `CLI_API_${code}`;
  }
  return "CLI_EXIT";
}
class ReleaseFailure extends Error {
  constructor(code) {
    super("Release unconfirmed");
    this.code = code;
  }
}
export function releaseCode(error) {
  return error instanceof ReleaseFailure ? error.code : "INTERNAL";
}
export async function publish(
  env,
  execute = spawnSync,
  request = fetch,
  trust,
) {
  const progress = { stage: "INPUT", api: "" };
  try {
    await deploy(env, execute, request, trust, progress);
  } catch {
    throw new ReleaseFailure(progress.stage + progress.api);
  }
}
async function deploy(env, execute, request, trust, progress) {
  const t = target(env);
  const dir = join(env.RUNNER_TEMP, "release");
  const emails = allowedEmails(env.ACCESS_ALLOWED_EMAILS_JSON);
  check(
    env.GITHUB_EVENT_NAME === "push" &&
      env.PHOTO_BACKUP_MODE === "publish" &&
      emails &&
      token(env.CLOUDFLARE_API_TOKEN) &&
      manifest(dir, true) === env.MANIFEST,
  );
  const get = reader(env, env.CLOUDFLARE_API_TOKEN, request, progress);
  progress.stage = "PRE_WORKER";
  const worker = await workerMetadata(get, t, trust);
  progress.stage = "PRE_ACTIVE";
  const active = await activeVersion(get);
  progress.stage = "SCOPE";
  check(
    scope(env, env.AUDIENCE, env.TIME, { ...worker, active }) === env.SCOPE,
  );
  // Both protected jobs validate the exact merge parents before issuing RESET_HEAD.
  progress.stage = "RESET_AUTH";
  const reset = active.tag === "v1";
  check(
    active.app &&
      (reset ? /^[a-f0-9]{40}$/.test(env.RESET_HEAD) : !env.RESET_HEAD),
  );
  if (reset) {
    // Wrangler independently reads this legacy service field to slice the
    // migration history. A missing tag can make it submit v1 a second time.
    progress.stage = "SERVICE";
    const { result } = await get("workers/services/photo-backup");
    const tag = result?.default_environment?.script?.migration_tag;
    progress.stage = "SERVICE_TAG_MISSING";
    check(typeof tag === "string" && tag.length > 0);
    progress.stage = "SERVICE_TAG_MISMATCH";
    check(tag === active.tag);
  }
  progress.stage = "PRE_LOGIN";
  await login(worker.host, request);
  progress.stage = "AGE";
  const age = Date.now() - Number(env.TIME);
  check(age >= 0 && age < 300000);
  progress.stage = "PREPARE";
  const home = mkdtempSync(join(env.RUNNER_TEMP, "private-"));
  let receipt;
  try {
    const path = join(home, "bindings.json");
    writeFileSync(
      path,
      JSON.stringify({ ACCESS_ALLOWED_EMAILS_JSON: JSON.stringify(emails) }),
      {
        flag: "wx",
        mode: 0o600,
      },
    );
    const { B2_BUCKET, B2_REGION, SHARE_EPOCH } = t;
    const settings = {
      ...config(dir),
      workers_dev: true,
      secrets: {
        required: [
          "B2_KEY_ID",
          "B2_APPLICATION_KEY",
          "ACCESS_ALLOWED_EMAILS_JSON",
        ],
      },
      vars: {
        B2_BUCKET,
        B2_REGION,
        SHARE_EPOCH,
        AUD: `sha256:${env.AUDIENCE}`,
      },
    };
    // Keep the destructive directive out of the checked-in CLI config.
    if (reset) settings.migrations[1].deleted_classes = ["Household"];
    else delete settings.migrations;
    writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(settings));
    progress.stage = "CLI_PROCESS";
    const result = execute(
      join(env.RUNNER_TEMP, "cli/node_modules/.bin/wrangler"),
      [
        "deploy",
        "bundle/worker.js",
        "--no-bundle",
        "--config",
        "wrangler.jsonc",
        "--secrets-file",
        path,
        "--message",
        `main ${env.GITHUB_SHA}`,
      ],
      {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 180000,
        env: {
          PATH: env.PATH,
          HOME: home,
          TMPDIR: home,
          CI: "true",
          WRANGLER_WRITE_LOGS: "false",
          WRANGLER_SEND_METRICS: "false",
          CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
          CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
        },
      },
    );
    if (result.error || result.signal || result.status !== 0) {
      progress.stage = cliFailure(result);
      throw Error();
    }
    progress.stage = "CLI_RECEIPT";
    const ids = [
      ...result.stdout.matchAll(
        /^Current Version ID: ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})[ \t]*$/gm,
      ),
    ];
    receipt = ids[0]?.[1];
    check(ids.length === 1 && receipt && receipt !== active.id);
    progress.stage = "CLI_BINDINGS";
    check(
      /^env\.HOUSEHOLD \(HouseholdV2\)\s+Durable Object/m.test(result.stdout) &&
        !/^env\.ASSETS\b/m.test(result.stdout),
    );
    progress.stage = "CLEANUP";
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  progress.stage = "POST_WORKER";
  check(equal(await workerMetadata(get, t, trust), worker));
  progress.stage = "POST_ACTIVE";
  const deployed = await activeVersion(get, {}, receipt);
  progress.stage = "POST_NAMESPACE";
  check(
    deployed.tag === "v2" &&
      (deployed.namespace !== active.namespace) === reset,
  );
  progress.stage = "POST_LOGIN";
  await login(worker.host, request);
}
if (import.meta.main) {
  if (process.argv[2] === "manifest") console.log(manifest("."));
  else if (process.argv[2] === "publish") {
    try {
      await publish(process.env);
      console.log("Version receipt, bindings and anonymous login confirmed");
    } catch (error) {
      console.error(`RELEASE_${releaseCode(error)}`);
      console.error(
        "Release unconfirmed. Check active version before any retry.",
      );
      process.exitCode = 1;
    }
  } else process.exitCode = 1;
}
