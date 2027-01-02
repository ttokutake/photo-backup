import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  constants,
  createReadStream,
  lstatSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";

const inputs = [
  "tests/spec",
  "e2e/household-model.spec.ts",
  "tests/fixtures",
  "server/household.ts",
  "server/db",
  "server/worker.ts",
  "server/backup.ts",
  "server/library.ts",
  "server/s3.ts",
  "server/config.ts",
  "shared",
  "scripts/dev.ts",
  "scripts/storage.ts",
  "scripts/seed.ts",
  "scripts/signature.ts",
  "wrangler.jsonc",
  "playwright.config.ts",
  "infra/model.ts",
  ".github/workflows/ci.yml",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".node-version",
];

function changed(before: string | undefined) {
  // 浅いチェックアウトで変更前のコミットがない場合も検査する。
  if (!before || !/^[0-9a-f]{40}$/.test(before)) return true;
  try {
    execFileSync(
      "git",
      ["diff", "--quiet", `${before}^{commit}`, "HEAD", "--", ...inputs],
      {
        stdio: "ignore",
      },
    );
    return false;
  } catch {
    return true;
  }
}

function run(command: string, ...args: string[]) {
  execFileSync(command, args, { stdio: "inherit" });
}

async function verify() {
  const {
    APALACHE: version,
    APALACHE_SHA256,
    QUINT_HOME,
    RUNNER_TEMP,
    JAVA_HOME_21_X64,
  } = process.env;
  if (
    !version ||
    !APALACHE_SHA256 ||
    !QUINT_HOME ||
    !RUNNER_TEMP ||
    !JAVA_HOME_21_X64 ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    !/^[a-f0-9]{64}$/.test(APALACHE_SHA256)
  )
    throw Error("検査ツールの設定が不正です");
  const archive = join(RUNNER_TEMP, "apalache.tgz");
  const dist = join(QUINT_HOME, `apalache-dist-${version}`);
  mkdirSync(dist, { recursive: true });
  if (!lstatSync(archive, { throwIfNoEntry: false })) {
    const url = `https://github.com/apalache-mc/apalache/releases/download/v${version}/apalache.tgz`;
    run(
      "curl",
      "-fsSL",
      "--proto",
      "=https",
      "--retry",
      "2",
      "--max-time",
      "60",
      url,
      "-o",
      archive,
      "--write-out",
      "Release download: %{size_download} bytes\n",
    );
  } else console.log("検査ツールのキャッシュを使用します");
  // キャッシュを使う場合も展開前に固定値と照合する。
  if (!lstatSync(archive).isFile()) throw Error("検査ツールの取得先が不正です");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest("hex") !== APALACHE_SHA256)
    throw Error("検査ツールのハッシュが一致しません");
  run("tar", "-xzf", archive, "-C", dist);
  accessSync(join(dist, "apalache/bin/apalache-mc"), constants.X_OK);
  process.env.JAVA_HOME = JAVA_HOME_21_X64;
  process.env.PATH = `${join(JAVA_HOME_21_X64, "bin")}:${process.env.PATH}`;
  run(
    "pnpm",
    "exec",
    "quint",
    "verify",
    "tests/spec/household.qnt",
    "--backend",
    "tlc",
    "--apalache-version",
    version,
    "--invariants",
    "capacity",
    "visibility",
  );
}

switch (process.argv[2]) {
  case "changed":
    if (!process.env.GITHUB_OUTPUT) throw Error("検査の出力先がありません");
    if (changed(process.env.BEFORE))
      appendFileSync(process.env.GITHUB_OUTPUT, "required=true\n");
    else console.log("世帯モデルの検査対象に変更はありません");
    break;
  case "verify":
    await verify();
    break;
  default:
    process.exitCode = 1;
}
