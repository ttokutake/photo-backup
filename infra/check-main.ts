import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("main の検証に失敗しました");
}

function run(command: string, ...args: string[]) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: "pipe",
  }).replace(/\n+$/, "");
}

export async function checkMain(
  env: NodeJS.ProcessEnv,
  exec = run,
  wait: (ms: number) => void | Promise<void> = sleep,
) {
  const { GITHUB_SHA: sha, GITHUB_EVENT_NAME: event } = env;
  const repo = "ttokutake/photo-backup";
  const workflow = event === "push" ? "ci" : "access-audit";
  check(
    env.GITHUB_REPOSITORY === repo &&
      env.GITHUB_REPOSITORY_ID === "1517742452" &&
      ["push", "workflow_dispatch", "schedule"].includes(event ?? "") &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_RUN_ATTEMPT === "1" &&
      env.RUNNER_DEBUG !== "1" &&
      env.GITHUB_WORKFLOW_REF ===
        `${repo}/.github/workflows/${workflow}.yml@refs/heads/main` &&
      typeof sha === "string" &&
      env.GITHUB_WORKFLOW_SHA === sha &&
      /^[0-9a-f]{40}$/.test(sha) &&
      exec("git", "rev-parse", "--show-object-format") === "sha1" &&
      exec("git", "rev-parse", "HEAD") === sha,
  );

  type Row = Record<string, unknown>;
  const api = (
    path: string,
  ): {
    total_count: number;
    workflow_runs?: Row[];
    jobs?: Row[];
    check_runs?: Row[];
  } => JSON.parse(exec("gh", "api", `repos/${repo}/${path}`));
  let id: number | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    const { workflow_runs: runs, total_count } = api(
      `actions/runs?branch=main&event=dynamic&head_sha=${sha}`,
    );
    // 応答が複数ページに分かれていると一意性を確認できない。
    check(Array.isArray(runs) && runs.length === total_count);
    const matches = runs.filter(
      (r) =>
        r.path === "dynamic/github-code-scanning/codeql" &&
        r.name === "Push on main",
    );
    check(matches.length <= 1);
    const result = matches[0];
    if (result) {
      check(
        result.head_sha === sha &&
          result.head_branch === "main" &&
          result.event === "dynamic" &&
          result.run_attempt === 1 &&
          typeof result.id === "number" &&
          Number.isSafeInteger(result.id) &&
          result.id > 0,
      );
      if (result.conclusion === "success") {
        id = result.id;
        break;
      }
      check(result.conclusion === null);
    }
    if (attempt < 59) await wait(10000);
  }
  check(id);
  const jobs = api(`actions/runs/${id}/jobs`);
  check(
    jobs.total_count === 2 &&
      Array.isArray(jobs.jobs) &&
      jobs.jobs.length === 2,
  );
  for (const name of ["Analyze (actions)", "Analyze (javascript-typescript)"])
    check(
      jobs.jobs.some(
        (job) =>
          job.name === name &&
          job.head_sha === sha &&
          job.conclusion === "success",
      ),
    );

  // 別の配信元となる Cloudflare Workers and Pages GitHub App を拒否する。
  const builds = api(`commits/${sha}/check-runs?app_id=85455&filter=all`);
  check(
    builds.total_count === 0 &&
      Array.isArray(builds.check_runs) &&
      builds.check_runs.length === 0,
  );
  check(
    exec("gh", "api", `repos/${repo}/commits/main`, "--jq", ".sha") === sha,
  );
  check(env.GITHUB_OUTPUT);
  appendFileSync(env.GITHUB_OUTPUT, `sha=${sha}\n`);
}

if (import.meta.main) {
  try {
    await checkMain(process.env);
  } catch {
    // gh の出力、認証情報や API 応答はログに残さない。
    console.error("main の検証に失敗しました");
    process.exitCode = 1;
  }
}
