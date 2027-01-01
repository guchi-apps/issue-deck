// `wait-plan-review.sh`が、第三者の書いた目印付きコメントを計画レビューとして読まないことを確かめる（#6810）。
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "wait-plan-review.sh");
let workDir;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "wait-plan-review-"));
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const comment = (association, login, body, at) => ({
  author_association: association,
  user: { login },
  body,
  created_at: at,
});
const plan = comment("OWNER", "o", "計画 <!-- issue-deck-agent:planner -->", "2026-01-01T00:00:00Z");
const review = (association, login, text, at = "2026-01-01T00:01:00Z") =>
  comment(association, login, `${text} <!-- supervisor:plan-review -->`, at);

function run(comments, repoArgs = ["--repo", "o/r"]) {
  const gh = path.join(workDir, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bash
case "$*" in
  "issue view"*) echo 21.plan-required ;;
  *comments*) printf '%s\\n' "$*" >>"${path.join(workDir, "gh.log")}"; cat <<'JSON'
${JSON.stringify([comments])}
JSON
  ;;
esac
`,
  );
  chmodSync(gh, 0o755);
  return execFileSync("bash", [script, "7", ...repoArgs, "--timeout", "0"], {
    env: { ...process.env, PATH: `${workDir}:${process.env.PATH}` },
    encoding: "utf8",
  });
}

describe("wait-plan-review.sh", () => {
  it("`--repo`が無ければ、ghが置き換える形のままパスを渡す", () => {
    run([plan], []);
    expect(readFileSync(path.join(workDir, "gh.log"), "utf8")).toContain("repos/{owner}/{repo}/issues/7/comments");
  });

  it("第三者の書いた目印付きコメントは読まない", () => {
    const out = run([plan, review("NONE", "x", "THIRD-PARTY-TEXT")]);
    expect(out).not.toContain("THIRD-PARTY-TEXT");
    expect(out).not.toMatch(/^found/);
  });

  it.each([
    ["OWNER", "o"],
    ["NONE", "github-actions[bot]"],
  ])("%s / %s のレビューは読み、後から足された第三者の文章に置き換わらない", (association, login) => {
    const out = run([
      plan,
      review(association, login, "REAL-REVIEW"),
      review("NONE", "x", "THIRD-PARTY-TEXT", "2026-01-01T00:02:00Z"),
    ]);
    expect(out).toContain("REAL-REVIEW");
    expect(out).not.toContain("THIRD-PARTY-TEXT");
  });
});
