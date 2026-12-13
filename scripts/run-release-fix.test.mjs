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

function run({ claude, pushBranch = "release-fix/3-1", prepare, gh = "exit 0" }) {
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
  const commit = (file, text, message) => {
    writeFileSync(path.join(clone, file), text);
    git(clone, "add", "-A");
    git(clone, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", message);
    return git(clone, "rev-parse", "HEAD");
  };
  // 既定は初期コミットを対象にする。モードごとの試験は、対象と追加の指定を作り替える
  const extra = prepare ? prepare({ clone, commit, init: git(clone, "rev-parse", "HEAD") }) : {};
  const head = extra.headSha ?? git(clone, "rev-parse", "HEAD");

  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const reports = path.join(dir, "reports.jsonl");
  const context = JSON.stringify({ branch: "release/3", headSha: head, pushBranch, budgetUsd: 10, instruction: "足し算にする", ...extra });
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
  const promptFile = path.join(dir, "prompt.txt");
  stub("claude", `cat >'${promptFile}'\n${claude}`);
  stub("gh", gh);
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
  const prompt = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
  return { origin, head, last: sent.at(-1), prompt };
}

const result = (structured) => `printf '%s' '${JSON.stringify({ subtype: "success", total_cost_usd: 1.25, structured_output: structured })}'`;

// 遅い実行先（Mac miniの統合検証）で既定の5秒に近づくため、制限時間を延ばす（#5783）
describe("run-release-fix.sh", { timeout: 10_000 }, () => {
  it("直した内容をrelease-fix/*へpushして報告し、リリースブランチは進めない", () => {
    const { origin, head, last } = run({ claude: `echo 'a + b' >add.js\n${result({ status: "fixed", summary: "直した" })}` });
    expect(last).toMatchObject({ status: "succeeded", releaseFix: { outcome: "pushed", costUsd: 1.25, summary: "直した" } });
    expect(git(origin, "rev-parse", "release-fix/3-1")).toBe(last.releaseFix.resultSha);
    expect(git(origin, "rev-parse", "release-fix/3-1^")).toBe(head);
    expect(git(origin, "rev-parse", "release/3")).toBe(head);
  });

  it("プロンプトの1行目に使用量の帰属先を書く", () => {
    const { prompt } = run({ claude: result({ status: "cannot", summary: "確認のみ" }) });
    expect(prompt.startsWith("使用量の帰属: repository=guchi-apps/issue-deck publication=3\n")).toBe(true);
  });

  it("版上げ前に必ず失敗するversion-tag-checkのログは添付しない（#6306）", () => {
    const { prompt } = run({
      claude: result({ status: "cannot", summary: "確認のみ" }),
      gh: `if [[ "$2" == list ]]; then echo 1; else
  printf 'version-tag-check / version-tag-check\\tstep\\tタグが重複\\n'
  printf 'version-tag-check / deploy-config-check\\tstep\\t設定の不足\\n'
fi`,
    });
    expect(prompt).toContain("設定の不足");
    expect(prompt).not.toContain("タグが重複");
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

  it("drop: 指定したコミットを打ち消してpushする（Claudeは使わない）", () => {
    let bad;
    const { origin, last } = run({
      claude: "exit 1",
      prepare: ({ clone, commit }) => {
        bad = commit("bad.js", "bad\n", "bad");
        git(clone, "push", "--quiet", "origin", "HEAD:release/3");
        return { mode: "drop", commits: bad };
      },
    });
    expect(last.releaseFix).toMatchObject({ outcome: "pushed", costUsd: 0 });
    expect(git(origin, "ls-tree", "--name-only", "release-fix/3-1")).toBe("add.js");
  });

  const conflict = ({ clone, commit, init }) => {
    const theirs = commit("add.js", "theirs\n", "theirs");
    git(clone, "push", "--quiet", "origin", "HEAD:main");
    git(clone, "checkout", "--quiet", "--detach", init);
    const ours = commit("add.js", "ours\n", "ours");
    git(clone, "push", "--quiet", "--force", "origin", "HEAD:release/3");
    return { mode: "merge", commits: theirs, headSha: ours };
  };

  it("merge: 競合を解消したマージコミットをpushする", () => {
    const { origin, last, head } = run({
      claude: `echo 'both' >add.js\n${result({ status: "fixed", summary: "両方を残した" })}`,
      prepare: conflict,
    });
    expect(last.releaseFix.outcome).toBe("pushed");
    expect(git(origin, "rev-parse", "release-fix/3-1^1")).toBe(head);
    expect(git(origin, "show", "release-fix/3-1:add.js")).toBe("both");
  });

  it("merge: 競合の印が残っていればpushしない", () => {
    const { origin, last } = run({ claude: result({ status: "fixed", summary: "解消したつもり" }), prepare: conflict });
    expect(last.releaseFix.outcome).toBe("no_change");
    expect(() => git(origin, "rev-parse", "--verify", "release-fix/3-1")).toThrow();
  });
});
