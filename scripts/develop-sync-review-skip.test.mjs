import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

// 中身がmainに含まれる同期PR（release-sync/*）はレビューしない（#5902）。risk-checkの実物を一時リポジトリで動かす
const yaml = readFileSync(new URL("../.github/workflows/reusable-claude-review-develop.yml", import.meta.url), "utf8");
const block = yaml.split("      - name: パスパターンによる機械的リスク判定とレビュー実行ゲート判定\n")[1].split("  review-provider:\n")[0];
const script = block.split("        run: |\n")[1].split("\n").map((line) => line.slice(10)).join("\n");

let dir;
let published;
let followUp;

const git = (...args) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: dir,
    encoding: "utf8",
  }).trim();

function commit(file) {
  writeFileSync(path.join(dir, file), `${file}\n`);
  git("add", file);
  git("commit", "-qm", file);
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "sync-review-skip-"));
  git("init", "-q");
  git("update-ref", "refs/remotes/origin/develop", commit("base"));
  published = commit("release-notes");
  git("update-ref", "refs/remotes/origin/main", published);
  followUp = commit("conflict-fix");
  writeFileSync(path.join(dir, "gh"), "#!/bin/bash\n");
  chmodSync(path.join(dir, "gh"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(headRef, headSha) {
  git("checkout", "-q", headSha);
  const output = path.join(dir, "output");
  writeFileSync(output, "");
  const result = spawnSync("bash", ["-c", script], { cwd: dir, encoding: "utf8", env: {
    ...process.env, PATH: `${dir}:${process.env.PATH}`, BASE_REF: "develop", HEAD_REF: headRef, HEAD_SHA: headSha,
    ISSUE_NUMBER: "", PR_NUMBER: "1", MERGE_POLICY: "relaxed", RISK_PATHS: "", DEPENDENCY_CHECK: "major", LOCK_FILES: "",
    REVIEW_FILE_THRESHOLD: "10", REVIEW_LINE_THRESHOLD: "500", GITHUB_RUN_ID: "1",
    GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
  } });
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(output, "utf8");
}

it("headがmainに含まれる同期PRはレビューしない", () => {
  expect(run("release-sync/main-abc", published)).toContain("needs-review=false");
});

it("コミットを足した同期PRはレビューする", () => {
  expect(run("release-sync/main-abc", followUp)).toContain("needs-review=true");
});

it("同期PRでないブランチは、headがmainに含まれていてもレビューする", () => {
  expect(run("feature/x", published)).toContain("needs-review=true");
});
