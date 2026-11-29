// 公開の自動修正のランナー（#5714）。`curl`と`claude`を代役にして、一時リポジトリで
// 「直す内容を取得 → 展開 → 修正 → コミット → release-fix/* へpush → 報告」を通す。
// 特に、**リリースブランチ自体は進めない**ことと、直す変更が無ければpushしないことを固定する。

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runner = path.join(repoRoot, "scripts", "run-release-fix.sh");
const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

function run({ claude, pushBranch = "release-fix/3-1" }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "release-fix-"));
  tempDirs.push(dir);
  const origin = path.join(dir, "origin.git");
  const clone = path.join(dir, "clone");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "--quiet", origin, clone], { stdio: "ignore" });
  writeFileSync(path.join(clone, "add.js"), "a - b\n");
  git(clone, "add", "-A");
  git(clone, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "init");
  git(clone, "push", "--quiet", "origin", "HEAD:main", "HEAD:release/3");
  const head = git(clone, "rev-parse", "HEAD");

  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const reports = path.join(dir, "reports.jsonl");
  const context = JSON.stringify({ branch: "release/3", headSha: head, pushBranch, budgetUsd: 10, instruction: "足し算にする" });
  const stub = (name, body) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  stub(
    "curl",
    `cat >/dev/null
body=""
while (($#)); do [[ "$1" == "--data-binary" ]] && body="$2"; shift; done
if [[ -z "$body" ]]; then printf '%s' '${context}'; else printf '%s\\n' "$body" >>'${reports}'; fi`,
  );
  stub("claude", `cat >/dev/null\n${claude}`);
  stub("gh", "exit 0");
  const repos = path.join(dir, "repos.conf");
  writeFileSync(repos, `guchi-apps/issue-deck ${clone}\n`);

  execFileSync("bash", [runner, "--run", "guchi-apps", "issue-deck", "job1", "sonnet"], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      APP_BASE_URL: "http://example.invalid",
      DISPATCH_SECRET: "secret",
      DISPATCH_HOST_NAME: "test-host",
      ISSUE_DECK_LOCAL_REPOS_CONFIG: repos,
      ISSUE_DECK_RELEASE_FIX_ROOT: path.join(dir, "work"),
    },
    stdio: "pipe",
  });
  const sent = existsSync(reports) ? readFileSync(reports, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { origin, head, last: sent.at(-1) };
}

const result = (structured) => `printf '%s' '${JSON.stringify({ subtype: "success", total_cost_usd: 1.25, structured_output: structured })}'`;

describe("run-release-fix.sh", () => {
  it("直した内容をrelease-fix/*へpushして報告し、リリースブランチは進めない", () => {
    const { origin, head, last } = run({ claude: `echo 'a + b' >add.js\n${result({ status: "fixed", summary: "直した" })}` });
    expect(last).toMatchObject({ status: "succeeded", releaseFix: { outcome: "pushed", costUsd: 1.25, summary: "直した" } });
    expect(git(origin, "rev-parse", "release-fix/3-1")).toBe(last.releaseFix.resultSha);
    expect(git(origin, "rev-parse", "release-fix/3-1^")).toBe(head);
    expect(git(origin, "rev-parse", "release/3")).toBe(head);
  });

  it("変更が無ければpushしない", () => {
    const { origin, last } = run({ claude: result({ status: "fixed", summary: "何もしていない" }) });
    expect(last.releaseFix.outcome).toBe("no_change");
    expect(() => git(origin, "rev-parse", "--verify", "release-fix/3-1")).toThrow();
  });

  it("pushする先がrelease-fix/*でなければ何もしない", () => {
    const { origin, head, last } = run({ pushBranch: "main", claude: "echo x >add.js" });
    expect(last.status).toBe("failed");
    expect(git(origin, "rev-parse", "main")).toBe(head);
  });
});
