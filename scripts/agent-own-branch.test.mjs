import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = resolve("scripts/agent-own-branch.sh");
let dir;
let binDir;
let env;

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
  });

/** bare の origin と develop / issue-12 を持つ作業リポジトリを作る */
function setupRemoteRepo({ withDevelop = true } = {}) {
  const remote = mkdtempSync(join(tmpdir(), "issue-deck-own-branch-remote-"));
  const seed = mkdtempSync(join(tmpdir(), "issue-deck-own-branch-seed-"));
  try {
    git(remote, "init", "--bare", "-q");
    git(seed, "init", "-q", "-b", withDevelop ? "develop" : "main");
    writeFileSync(join(seed, "base.txt"), "line1\n");
    git(seed, "add", "base.txt");
    git(seed, "commit", "-q", "-m", "initial");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "-q", "origin", withDevelop ? "develop" : "main");

    git(dir, "remote", "add", "origin", remote);
    git(dir, "fetch", "-q", "origin");
    const baseRef = withDevelop ? "origin/develop" : "origin/main";
    git(dir, "checkout", "-q", "-B", "issue-12", baseRef);
    writeFileSync(join(dir, "feature.txt"), "from issue-12\n");
    git(dir, "add", "feature.txt");
    git(dir, "commit", "-q", "-m", "feature commit");
    return { remote, seed };
  } catch (error) {
    rmSync(remote, { recursive: true, force: true });
    rmSync(seed, { recursive: true, force: true });
    throw error;
  }
}

let extraTempDirs = [];

beforeEach(() => {
  extraTempDirs = [];
  dir = mkdtempSync(join(tmpdir(), "issue-deck-own-branch-"));
  binDir = mkdtempSync(join(tmpdir(), "issue-deck-own-branch-bin-"));
  writeFileSync(join(binDir, "gh"), '#!/bin/bash\necho "$*" > "$HOME/gh-args"\n', { mode: 0o755 });
  env = {
    ...process.env,
    HOME: binDir,
    PATH: `${binDir}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  delete env.ISSUE_DECK_ISSUE_NUMBER;
  execFileSync("git", ["init", "-q", "-b", "issue-12", dir]);
});

afterEach(() => {
  spawnSync("chmod", ["-R", "u+w", binDir]);
  rmSync(dir, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
  for (const extra of extraTempDirs) {
    rmSync(extra, { recursive: true, force: true });
  }
});

const run = (args, extraEnv = {}) =>
  spawnSync("bash", [script, ...args], { cwd: dir, env: { ...env, ...extraEnv }, encoding: "utf8" });

describe("agent-own-branch.sh", () => {
  it("11.localの解除はブランチ名の番号だけを対象にする", () => {
    expect(run(["unlabel"]).status).toBe(0);
    expect(readFileSync(join(binDir, "gh-args"), "utf8").trim()).toBe("issue edit 12 --remove-label 11.local");
  });

  it("余分な引数と未知の操作は断る", () => {
    expect(run(["push", "--force"]).status).toBe(1);
    expect(run(["unlabel", "13"]).status).toBe(1);
    expect(run(["merge"]).status).toBe(1);
    expect(run(["merge-develop", "origin/main"]).status).toBe(1);
    expect(run(["merge-develop", "--no-ff"]).status).toBe(1);
  });

  it("担当ブランチ以外では何もしない", () => {
    execFileSync("git", ["-C", dir, "checkout", "-q", "-b", "develop"]);
    expect(run(["push"]).status).toBe(1);
    expect(run(["merge-develop"]).status).toBe(1);

    execFileSync("git", ["-C", dir, "checkout", "-q", "-b", "main"]);
    expect(run(["merge-develop"]).status).toBe(1);
  });

  it("ISSUE_DECK_ISSUE_NUMBER と異なる担当ブランチでは拒否する", () => {
    expect(run(["unlabel"], { ISSUE_DECK_ISSUE_NUMBER: "99" }).status).toBe(1);
    expect(run(["merge-develop"], { ISSUE_DECK_ISSUE_NUMBER: "99" }).status).toBe(1);
    expect(run(["unlabel"], { ISSUE_DECK_ISSUE_NUMBER: "12" }).status).toBe(0);
  });

  it("merge-develop は最新の origin/develop を担当ブランチへ取り込む", () => {
    const { remote, seed } = setupRemoteRepo();
    extraTempDirs.push(remote, seed);

    writeFileSync(join(seed, "develop-only.txt"), "from develop\n");
    git(seed, "add", "develop-only.txt");
    git(seed, "commit", "-q", "-m", "develop update");
    git(seed, "push", "-q", "origin", "develop");

    const result = run(["merge-develop"], { ISSUE_DECK_ISSUE_NUMBER: "12" });
    expect(result.status).toBe(0);
    expect(readFileSync(join(dir, "develop-only.txt"), "utf8")).toBe("from develop\n");
    expect(readFileSync(join(dir, "feature.txt"), "utf8")).toBe("from issue-12\n");
    // マージコミットが作られている（親が2つ）
    const parents = git(dir, "rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ");
    expect(parents).toHaveLength(3);
    expect(git(dir, "log", "-1", "--format=%an <%ae>").trim()).toBe("Claude Code <claude-code@example.com>");
  });

  it("merge-develop で競合したときはマージを中止して元の状態へ戻す", () => {
    const { remote, seed } = setupRemoteRepo();
    extraTempDirs.push(remote, seed);

    writeFileSync(join(dir, "base.txt"), "issue-12 change\n");
    git(dir, "add", "base.txt");
    git(dir, "commit", "-q", "-m", "issue-12 edit base");
    const headBefore = git(dir, "rev-parse", "HEAD").trim();

    writeFileSync(join(seed, "base.txt"), "develop change\n");
    git(seed, "add", "base.txt");
    git(seed, "commit", "-q", "-m", "develop edit base");
    git(seed, "push", "-q", "origin", "develop");

    const result = run(["merge-develop"], { ISSUE_DECK_ISSUE_NUMBER: "12" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("base.txt");
    expect(result.stderr).toContain("競合");
    // MERGE_HEAD は残らず、HEAD も作業ツリーもマージ前のまま
    expect(spawnSync("git", ["-C", dir, "rev-parse", "--quiet", "--verify", "MERGE_HEAD"]).status).not.toBe(0);
    expect(git(dir, "rev-parse", "HEAD").trim()).toBe(headBefore);
    expect(readFileSync(join(dir, "base.txt"), "utf8")).toBe("issue-12 change\n");
    expect(git(dir, "status", "--porcelain").trim()).toBe("");
  });

  it("すでに別のマージが進行中のときは中止せずに拒否する", () => {
    const { remote, seed } = setupRemoteRepo();
    extraTempDirs.push(remote, seed);

    writeFileSync(join(dir, "base.txt"), "issue-12 change\n");
    git(dir, "add", "base.txt");
    git(dir, "commit", "-q", "-m", "issue-12 edit base");

    writeFileSync(join(seed, "base.txt"), "develop change\n");
    git(seed, "add", "base.txt");
    git(seed, "commit", "-q", "-m", "develop edit base");
    git(seed, "push", "-q", "origin", "develop");
    git(dir, "fetch", "-q", "origin", "develop");
    // 先に競合するマージを開始しておく
    // コミッター未設定の環境（CI）でも競合まで進めるよう、identity入りのenvで実行する
    expect(spawnSync("git", ["-C", dir, "merge", "--no-edit", "origin/develop"], { env }).status).not.toBe(0);
    expect(spawnSync("git", ["-C", dir, "rev-parse", "--quiet", "--verify", "MERGE_HEAD"]).status).toBe(0);

    const result = run(["merge-develop"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("マージが進行中");
    // 既存の MERGE_HEAD を勝手に abort しない
    expect(spawnSync("git", ["-C", dir, "rev-parse", "--quiet", "--verify", "MERGE_HEAD"]).status).toBe(0);
  });

  it("origin に develop が無いリポジトリでは失敗する", () => {
    const { remote, seed } = setupRemoteRepo({ withDevelop: false });
    extraTempDirs.push(remote, seed);

    const result = run(["merge-develop"]);
    expect(result.status).not.toBe(0);
  });

  it("run-issue-session.sh は Claude Code・Codex・Gemini のすべてへ決まった入口と担当Issue番号を渡す", () => {
    const runSession = resolve("scripts/run-issue-session.sh");
    const scriptsDir = resolve("scripts");
    const prompt = join(binDir, "prompt.md");
    writeFileSync(prompt, "prompt");
    writeFileSync(join(binDir, "tmux"), '#!/bin/bash\necho "repo-issue-12"\n', { mode: 0o755 });
    writeFileSync(join(binDir, "curl"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    writeFileSync(
      join(binDir, "claude"),
      [
        "#!/bin/bash",
        'if [[ "${1:-}" == "--help" ]]; then echo "--append-system-prompt --name"; exit 0; fi',
        'printf "%s\\0" "$@" > "$HOME/claude-args"',
        'printf "%s" "${ISSUE_DECK_ISSUE_NUMBER:-}" > "$HOME/claude-issue"',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    writeFileSync(
      join(binDir, "codex"),
      [
        "#!/bin/bash",
        'if [[ "${1:-}" == "sandbox" ]]; then exit 1; fi',
        'printf "%s\\0" "$@" > "$HOME/codex-args"',
        'printf "%s" "${ISSUE_DECK_ISSUE_NUMBER:-}" > "$HOME/codex-issue"',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    writeFileSync(
      join(binDir, "agy"),
      [
        "#!/bin/bash",
        'printf "%s\\0" "$@" > "$HOME/agy-args"',
        'printf "%s" "${ISSUE_DECK_ISSUE_NUMBER:-}" > "$HOME/agy-issue"',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    const commonEnv = {
      ...env,
      ISSUE_DECK_DEV_SERVER: "0",
      ISSUE_DECK_REPO_SLUG: "owner/repo",
      ISSUE_DECK_SKIP_SCRIPTS_SYNC_CHECK: "1",
      ISSUE_DECK_WORKTREE_BASE: join(binDir, "wt-base"),
      ISSUE_DECK_SESSION_STATE_DIR: join(binDir, "state"),
      CODEX_HOME: join(binDir, "no-codex"),
      TMUX: "/fake",
    };

    // Claude Code: 完全一致の許可規則 + システムプロンプト + 担当Issue番号
    execFileSync("bash", [runSession, "12", "0", prompt], {
      cwd: dir,
      env: { ...commonEnv, ISSUE_DECK_AGENT: "claude" },
    });
    const claudeArgs = readFileSync(join(binDir, "claude-args"), "utf8").split("\0");
    const allowedTools = claudeArgs[claudeArgs.indexOf("--allowedTools") + 1].split(",");
    expect(allowedTools).toContain(`Bash(${scriptsDir}/agent-own-branch.sh merge-develop)`);
    expect(allowedTools).not.toContain("Bash(git merge:*)");
    expect(claudeArgs[claudeArgs.indexOf("--append-system-prompt") + 1]).toContain(
      "agent-own-branch.sh merge-develop",
    );
    expect(readFileSync(join(binDir, "claude-issue"), "utf8")).toBe("12");

    // Codex: キックオフプロンプト + 担当Issue番号（--ask-for-approval never）
    execFileSync("bash", [runSession, "12", "0", prompt], {
      cwd: dir,
      env: { ...commonEnv, ISSUE_DECK_AGENT: "codex" },
    });
    const codexArgs = readFileSync(join(binDir, "codex-args"), "utf8").split("\0");
    expect(codexArgs.join("\n")).toContain("agent-own-branch.sh merge-develop");
    expect(readFileSync(join(binDir, "codex-issue"), "utf8")).toBe("12");

    // Gemini: settings に agent-own-branch.sh + キックオフ追記 + 担当Issue番号
    execFileSync("bash", [runSession, "12", "0", prompt], {
      cwd: dir,
      env: { ...commonEnv, ISSUE_DECK_AGENT: "gemini" },
    });
    const agyArgs = readFileSync(join(binDir, "agy-args"), "utf8").split("\0");
    const settings = JSON.parse(agyArgs[agyArgs.indexOf("--settings") + 1]);
    expect(settings.permissions.allow).toContain(`command(${scriptsDir}/agent-own-branch.sh)`);
    expect(settings.permissions.allow).not.toContain("command(git merge)");
    expect(agyArgs[agyArgs.indexOf("--prompt-interactive") + 1]).toContain(
      `${scriptsDir}/agent-own-branch.sh merge-develop`,
    );
    expect(readFileSync(join(binDir, "agy-issue"), "utf8")).toBe("12");
  }, 30000);
});
