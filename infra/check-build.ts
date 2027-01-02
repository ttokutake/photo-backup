import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { manifest } from "./release.ts";

if (!process.env.RUNNER_TEMP || !process.env.GITHUB_OUTPUT)
  throw Error("検査の出力先がありません");
const digest = manifest(".");
const output = join(process.env.RUNNER_TEMP, "roundtrip");
const worker = "bundle/worker.js";
execFileSync(
  "pnpm",
  [
    "exec",
    "wrangler",
    "deploy",
    worker,
    "--no-bundle",
    "--config",
    "wrangler.jsonc",
    "--dry-run",
    "--outdir",
    output,
  ],
  { stdio: "inherit" },
);
if (!readFileSync(worker).equals(readFileSync(join(output, "worker.js"))))
  throw Error("再梱包で Worker が変わりました");
execFileSync("pnpm", ["test:e2e"], { stdio: "inherit" });
if (manifest(".") !== digest)
  throw Error("ブラウザー検査中に配信資材が変わりました");
appendFileSync(process.env.GITHUB_OUTPUT, `manifest=${digest}\n`);
