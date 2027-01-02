import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkMain } from "./check-main.ts";

const sha = "a".repeat(40);
const repo = "ttokutake/photo-backup";
const ref = "refs/heads/main";
const run = {
  id: 123,
  name: "Push on main",
  path: "dynamic/github-code-scanning/codeql",
  head_sha: sha,
  event: "dynamic",
  head_branch: "main",
  run_attempt: 1,
  conclusion: "success",
};
const jobs = ["Analyze (javascript-typescript)", "Analyze (actions)"].map(
  (name) => ({ name, head_sha: sha, conclusion: "success" }),
);

function fixture(ctx: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "check-main-"));
  ctx.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  writeFileSync(output, "");
  const env = {
    GITHUB_OUTPUT: output,
    GITHUB_REPOSITORY: repo,
    GITHUB_REPOSITORY_ID: "1517742452",
    GITHUB_REF: ref,
    GITHUB_REF_PROTECTED: "true",
    GITHUB_EVENT_NAME: "push",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_SHA: sha,
    GITHUB_WORKFLOW_SHA: sha,
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/ci.yml@${ref}`,
  };
  const calls: string[] = [];
  async function verify({
    runs = [run],
    total,
    list = jobs,
    count = list.length,
    builds = 0,
    main = sha,
    format = "sha1",
    head = sha,
    start = 0,
  }: {
    runs?: unknown[];
    total?: number;
    list?: typeof jobs;
    count?: number;
    builds?: number;
    main?: string;
    format?: string;
    head?: string;
    start?: number;
  } = {}) {
    let attempts = 0;
    const exec = (command: string, ...args: string[]) => {
      const path = [command, ...args].join(" ");
      calls.push(path);
      switch (path) {
        case "git rev-parse --show-object-format":
          return format;
        case "git rev-parse HEAD":
          return head;
        case `gh api repos/${repo}/actions/runs?branch=main&event=dynamic&head_sha=${sha}`: {
          const rows = attempts++ < start ? [] : runs;
          return JSON.stringify({
            total_count: total ?? rows.length,
            workflow_runs: rows,
          });
        }
        case `gh api repos/${repo}/actions/runs/123/jobs`:
          return JSON.stringify({ total_count: count, jobs: list });
        case `gh api repos/${repo}/commits/${sha}/check-runs?app_id=85455&filter=all`:
          return JSON.stringify({ total_count: builds, check_runs: [] });
        case `gh api repos/${repo}/commits/main --jq .sha`:
          return main;
        default:
          throw Error("想定外の呼び出し");
      }
    };
    await checkMain(env, exec, (ms) => {
      assert.equal(ms, 10000);
      calls.push("wait");
    });
  }
  return { env, calls, verify, read: () => readFileSync(output, "utf8") };
}

test("保護された main の初回だけ、照合後に SHA を出力する", async (ctx) => {
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    const { env, verify, read, calls } = fixture(ctx);
    env.GITHUB_EVENT_NAME = event;
    if (event !== "push")
      env.GITHUB_WORKFLOW_REF = `${repo}/.github/workflows/access-audit.yml@${ref}`;
    await verify();
    assert.equal(read(), `sha=${sha}\n`);
    assert.equal(calls.length, 6);
  }
});

test("リポジトリ、イベント、実行元、コミットが異なる場合は API を呼ばない", async (ctx) => {
  const { env, verify, read, calls } = fixture(ctx);
  for (const change of [
    { GITHUB_REPOSITORY: "other" },
    { GITHUB_REPOSITORY_ID: "1" },
    { GITHUB_REF: "other" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "workflow_dispatch" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { RUNNER_DEBUG: "1" },
    { GITHUB_WORKFLOW_REF: "other" },
    { GITHUB_WORKFLOW_SHA: "other" },
    {
      GITHUB_SHA: sha + "f".repeat(24),
      GITHUB_WORKFLOW_SHA: sha + "f".repeat(24),
    },
  ]) {
    await assert.rejects(
      checkMain({ ...env, ...change }, (...args) => {
        calls.push(args.join(" "));
        return "";
      }),
    );
  }
  assert.equal(calls.length, 0);
  await assert.rejects(verify({ format: "sha256" }));
  await assert.rejects(verify({ head: "other" }));
  assert.ok(calls.every((c) => c.startsWith("git ")));
  assert.equal(read(), "");
});

test("CodeQL の欠落・重複・不一致、別の配信元、main 更新を拒否する", async (ctx) => {
  const { verify, read } = fixture(ctx);
  for (const change of [
    { id: "1/../" },
    { head_sha: "other" },
    { head_branch: "other" },
    { event: "push" },
    { run_attempt: 2 },
    { conclusion: "failure" },
    { conclusion: "waiting" },
  ])
    await assert.rejects(verify({ runs: [{ ...run, ...change }] }));
  for (const options of [
    { runs: [run, run] },
    { total: 2 },
    { count: 3 },
    { list: jobs.slice(1) },
    { list: [...jobs, jobs[0]] },
    { list: [jobs[0], jobs[0]] },
    { list: [jobs[0], { ...jobs[1], head_sha: "other" }] },
    { list: [{ ...jobs[0], conclusion: "skipped" }, jobs[1]] },
    { builds: 1 },
    { main: "other" },
  ])
    await assert.rejects(verify(options));
  assert.equal(read(), "");
});

test("10秒間隔の照合は最大60回。時間切れなら出力しない", async (ctx) => {
  const { verify, read, calls } = fixture(ctx);
  await assert.rejects(verify({ runs: [{ ...run, conclusion: null }] }));
  assert.equal(calls.filter((x) => x === "wait").length, 59);
  assert.equal(calls.filter((x) => x.startsWith("gh ")).length, 60);
  assert.equal(read(), "");
  await verify({ start: 59 });
  assert.equal(read(), `sha=${sha}\n`);
});
