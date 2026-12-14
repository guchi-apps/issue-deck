// `.github/workflows/reusable-release-flow-version.yml`の版上げステップ（#5881）を、実物のgitリポジトリで走らせる。
// 構成はMorrowと同じ（ルートの`package.json`と、`scripts.version`がiOSの版番号を書き換える）。
// 積んだコミットが`isVersionOnlyDiff`を通らないと、公開フローは点検と版上げを繰り返す。

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { publishVersionRunTitle } from "../src/lib/publish-flow/branch";
import { isVersionOnlyDiff } from "../src/lib/publish-flow/decide";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(path.join(repoRoot, ".github/workflows", file), "utf8");

function extractRunScript(yaml, stepName) {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  const runIndex = lines.findIndex((line, index) => index > start && line.trim() === "run: |");
  if (start < 0 || runIndex < 0) throw new Error(`ステップが見つかりません: ${stepName}`);
  const body = [];
  const indent = lines[runIndex].search(/\S/) + 2;
  for (const line of lines.slice(runIndex + 1)) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

const PBXPROJ = "ios/Morrow.xcodeproj/project.pbxproj";
let workDir;

afterEach(() => rmSync(workDir, { recursive: true, force: true }));

function setup() {
  workDir = mkdtempSync(path.join(tmpdir(), "release-flow-version-"));
  const origin = path.join(workDir, "origin.git");
  const repo = path.join(workDir, "repo");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  execFileSync("git", ["init", "--quiet", "--bare", origin], { env });
  execFileSync("git", ["clone", "--quiet", origin, repo], { env, stdio: "pipe" });

  mkdirSync(path.join(repo, "ios/Morrow.xcodeproj"), { recursive: true });
  writeFileSync(
    path.join(repo, "package.json"),
    `${JSON.stringify({ name: "morrow", version: "1.2.0", scripts: { version: `node ios/sync.mjs && git add ${PBXPROJ}` } }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(repo, "ios/sync.mjs"),
    `import { readFileSync, writeFileSync } from "node:fs";
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const file = "${PBXPROJ}";
writeFileSync(file, readFileSync(file, "utf8").replace(/MARKETING_VERSION = [^;]+;/g, \`MARKETING_VERSION = \${version};\`));
`,
  );
  const config = "\t\t\t\tCURRENT_PROJECT_VERSION = 1;\n\t\t\t\tMARKETING_VERSION = 1.2.0;\n\t\t\t\tNAME = Morrow;\n";
  writeFileSync(path.join(repo, PBXPROJ), `Debug\n${config}a\nb\nc\nd\ne\nf\ng\nRelease\n${config}`);
  git("add", "-A");
  git("commit", "--quiet", "-m", "init");
  git("push", "--quiet", "origin", "HEAD:refs/heads/main", "HEAD:refs/heads/release/1");
  git("checkout", "--quiet", "-B", "release/1");
  return { repo, env, git };
}

describe("版上げworkflow", () => {
  it("共有元から集計スクリプトを取得し、公開PRに使用量を結び付ける", () => {
    workDir = mkdtempSync(path.join(tmpdir(), "release-flow-usage-"));
    const bin = path.join(workDir, "bin");
    mkdirSync(bin);
    const usage = path.join(repoRoot, ".github/scripts/summarize-claude-usage.sh");
    writeFileSync(path.join(bin, "gh"), `#!/bin/bash\nif [ "$1" = api ]; then\n  printf '%s\\n' "$*" > "$TEST_DIR/api-args"\n  cat "$USAGE_SCRIPT"\nelif [ "$1" = pr ]; then\n  printf '%s\\n' "$*" > "$TEST_DIR/pr-args"\n  echo 42\nfi\n`, { mode: 0o755 });
    writeFileSync(path.join(bin, "curl"), '#!/bin/bash\nprintf "%s\\n" "$@" > "$TEST_DIR/curl-args"\n', { mode: 0o755 });
    const execution = path.join(workDir, "execution.json");
    writeFileSync(execution, JSON.stringify([{ type: "result", total_cost_usd: 1.5, num_turns: 2 }]));
    const workflow = read("reusable-release-flow-version.yml");
    expect(workflow).toContain("if: always() && steps.decision.outputs.execution_file != ''");
    expect(workflow).toContain("WORKFLOW_SHA: ${{ job.workflow_sha }}");
    const script = extractRunScript(workflow, "版上げのClaude使用量を報告する");
    execFileSync("bash", ["-c", script], { env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_DIR: workDir, USAGE_SCRIPT: usage,
      RUNNER_TEMP: workDir, BRANCH: "release/7", WORKFLOW_SHA: "abc123", EXECUTION_FILE: execution,
      AI_USAGE_REPORT_URL: "https://example.test/usage", PROGRESS_REPORT_SECRET: "dummy",
      GITHUB_REPOSITORY: "example/project", GITHUB_RUN_ID: "123", GITHUB_STEP_SUMMARY: path.join(workDir, "summary"),
    } });
    expect(readFileSync(path.join(workDir, "api-args"), "utf8")).toContain("ref=abc123");
    expect(readFileSync(path.join(workDir, "pr-args"), "utf8")).toContain("--head release/7 --base main --state open");
    const args = readFileSync(path.join(workDir, "curl-args"), "utf8").split("\n");
    const payload = JSON.parse(args[args.indexOf("--data-binary") + 1]);
    expect(payload.reports[0]).toMatchObject({ prNumber: 42, repository: "example/project", costUsd: 1.5 });
  });

  it("版ファイル・更新履歴・iOSの版番号だけの1コミットを積み、点検の許可範囲に収まる", () => {
    const { repo, env, git } = setup();
    const before = git("rev-parse", "HEAD").trim();
    const script = extractRunScript(read("reusable-release-flow-version.yml"), "版を書き換えてリリースブランチへ積む");
    execFileSync("bash", ["-c", script], {
      cwd: repo,
      stdio: "pipe",
      env: {
        ...env,
        BRANCH: "release/1",
        MAIN_VERSION: "1.2.0",
        STRUCTURED_OUTPUT: JSON.stringify({ bump_kind: "minor", changelog: "- 予定を並べ替えられます", usage: "" }),
        BUMP_KIND_INPUT: "",
        VERSION_FILE: "package.json",
        VERSION_QUERY: ".version",
        BUMP_COMMAND: "",
      },
    });

    const files = git("diff", "--name-only", before, "origin/release/1").trim().split("\n");
    expect(files.sort()).toEqual([".github/release-notes.md", PBXPROJ, "package.json"]);
    // GitHubのcompare APIが返すpatchと同じく、最初の`@@`以降だけを渡す
    const diff = git("diff", before, "origin/release/1", "--", PBXPROJ);
    const patches = { [PBXPROJ]: diff.slice(diff.indexOf("@@")) };
    expect(isVersionOnlyDiff(files, patches, "1.3.0")).toBe(true);
  });

  it("callerはサーバーが起動する名前・入力・run名と権限を持つ", () => {
    const caller = read("release-flow-version.yml");
    const runName = caller
      .match(/^run-name: (.+)$/m)[1]
      .replace("${{ inputs.branch }}", "release/1")
      .replace("${{ inputs.expected_sha }}", "abc");
    expect(runName).toBe(publishVersionRunTitle("release/1", "abc"));
    for (const input of ["branch", "expected_sha", "bump_kind"]) expect(caller).toMatch(new RegExp(`^      ${input}:$`, "m"));
    expect(caller).toContain("uses: ./.github/workflows/reusable-release-flow-version.yml");
    expect(caller).toContain("secrets: inherit");
    expect(caller).toContain("contents: write");
    expect(caller).toContain("id-token: write");
  });
});
