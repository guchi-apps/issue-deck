import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const adapter = resolve("scripts/antigravity-hook.py");
let dir;
let env;

beforeEach(() => {
  // macOSの一時ディレクトリはシンボリックリンク配下で、gitと$PWDは実体のパスを返す
  dir = realpathSync(mkdtempSync(join(tmpdir(), "issue-deck-agy-")));
  mkdirSync(join(dir, "bin"));
  const fake = (name, text) =>
    writeFileSync(join(dir, "bin", name), "#!/bin/bash\n" + text + "\n", { mode: 0o755 });
  fake("tmux", 'echo "repo-issue-69"');
  fake("gh", "exit 0");
  fake("curl", 'printf "%s\\n" "$*" >> "$HOME/requests"');
  fake("agy", 'printf "%s\\n" "$@" > "$HOME/args"');
  writeFileSync(join(dir, "dispatch.env"), "APP_BASE_URL=http://127.0.0.1:9\nDISPATCH_SECRET=dummy\n");
  writeFileSync(join(dir, "requests"), "");
  env = {
    HOME: dir, PATH: join(dir, "bin") + ":" + process.env.PATH,
    ISSUE_DECK_AGENT: "gemini", ISSUE_DECK_DEV_SERVER: "0",
    ISSUE_DECK_REPO_SLUG: "owner/repo", TMUX: "/fake",
    ISSUE_DECK_SESSION_STATE_DIR: join(dir, "state"),
    ISSUE_DECK_DISPATCH_ENV: join(dir, "dispatch.env"),
    ISSUE_DECK_NOTIFY_ENV: join(dir, "dispatch.env"),
  };
});
afterEach(() => {
  // ランチャーはフックのディレクトリを読み取り専用にする
  spawnSync("chmod", ["-R", "u+w", dir]);
  rmSync(dir, { recursive: true, force: true });
});

function notify(event, extra = {}) {
  execFileSync("python3", [adapter], {
    cwd: dir,
    env: { ...env, ISSUE_DECK_AGY_NUMBER: "69", ISSUE_DECK_AGY_REPO: "repo", ISSUE_DECK_AGY_SLUG: "owner/repo" },
    input: JSON.stringify({ hookEventName: event, conversationId: "child", ...extra }),
  });
  return readFileSync(join(dir, "requests"), "utf8");
}

describe("Antigravity CLI", () => {
  it("実装ランチャーから許可規則とフックを付けて起動し、最後に指示を渡す", () => {
    const prompt = join(dir, "prompt.md");
    writeFileSync(prompt, "prompt");
    execFileSync("bash", [resolve("scripts/run-issue-session.sh"), "69", "0", prompt], { cwd: dir, env });
    const args = readFileSync(join(dir, "args"), "utf8");
    expect(args).toMatch(/^--no-server\n--mode\naccept-edits\n--settings\n/);
    expect(args).toContain("command(git commit)");
    expect(args).toContain("agent-own-branch.sh)");
    expect(args).not.toContain('command(git push');
    expect(args).toContain(`\n--log-file\n`);
    expect(args).toMatch(/\n--prompt-interactive\n/);
    expect(args).toContain(prompt);
    expect(args).not.toContain("--continue");
  }, 30000);

  it("人が本体を信頼した記録があるときだけ、worktreeへ信頼を引き継ぐ（#6876）", () => {
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    const main = join(dir, "main");
    const worktree = join(dir, "issue-69");
    git("init", "-q", main);
    git("-C", main, "commit", "-q", "--allow-empty", "-m", "init");
    git("-C", main, "worktree", "add", "-q", worktree);
    const prompt = join(dir, "prompt.md");
    writeFileSync(prompt, "prompt");
    const trusted = () => {
      execFileSync("bash", [resolve("scripts/run-issue-session.sh"), "69", "0", prompt], { cwd: worktree, env });
      const args = readFileSync(join(dir, "args"), "utf8").split("\n");
      return JSON.parse(args[args.indexOf("--settings") + 1]).trustedWorkspaces;
    };
    const record = (projects) => writeFileSync(join(dir, ".claude.json"), JSON.stringify({ projects }));

    // 記録が無い・読めない・別の場所だけ・拒否は、どれも引き継がない
    expect(trusted()).toBeUndefined();
    writeFileSync(join(dir, ".claude.json"), "broken");
    expect(trusted()).toBeUndefined();
    record({ [dir]: { hasTrustDialogAccepted: true }, [main]: { hasTrustDialogAccepted: false } });
    expect(trusted()).toBeUndefined();

    record({ [main]: { hasTrustDialogAccepted: true } });
    expect(trusted()).toEqual([worktree]);

    rmSync(join(dir, ".claude.json"));
    mkdirSync(join(dir, ".gemini/antigravity-cli"), { recursive: true });
    writeFileSync(join(dir, ".gemini/antigravity-cli/settings.json"), JSON.stringify({ trustedWorkspaces: [main] }));
    expect(trusted()).toEqual([worktree]);
  }, 60000);

  it("設定に登録する3イベントを状態通知へ接続する", () => {
    const config = JSON.parse(execFileSync("python3", [adapter, "--config"], { encoding: "utf8" }));
    // この3イベントは `hooks` で包まない。包むと agy がファイルごと拒否する（#6832）
    const handlers = [{ type: "command", command: expect.stringMatching(/^python3 .*antigravity-hook\.py'?$/) }];
    expect(config).toEqual({
      "issue-deck": { SessionStart: handlers, PreInvocation: handlers, Stop: handlers },
    });
    expect(notify("SessionStart")).toContain('"activity": "working"');
    expect(notify("Stop")).toContain('"activity": "waiting_input"');
    expect(notify("PreInvocation").match(/"activity": "working"/g)).toHaveLength(2);
  }, 30000);

  it("裏の処理が残るStopは入力待ちにしない", () => {
    const requests = notify("Stop", { fullyIdle: false });
    expect(requests).toContain('"activity": "working"');
    expect(requests).not.toContain("waiting_input");
  }, 30000);

  it("ログの許可待ちを確認待ちにし、承認・拒否・取り消しで戻す（#6872）", async () => {
    const log = join(dir, "agy.log");
    const watcher = spawn("python3", [adapter, "--watch-log", log], {
      cwd: dir,
      env: { ...env, ISSUE_DECK_AGY_NUMBER: "69", ISSUE_DECK_AGY_REPO: "repo", ISSUE_DECK_AGY_SLUG: "owner/repo" },
      stdio: "ignore",
    });
    const reports = () =>
      [...readFileSync(join(dir, "requests"), "utf8").matchAll(/"activity": "(\w+)".*?"checkUserRequested": (\w+)/g)].map(
        (match) => `${match[1]} ${match[2]}`,
      );
    const write = (source, message) => appendFileSync(log, `I0102 04:27:42.020484    1109 ${source}] ${message}\n`);
    const ask = (step) => write("tool_confirmation_manager.go:301", `Surfacing tool confirmation: "Bash" at step ${step}`);
    const answer = (step, approved) =>
      write("input_loop.go:1659", `Responding to tool confirmation: convID=x, stepIdx=${step}, approved=${approved}, a=b`);
    const expectReports = (expected) => vi.waitFor(() => expect(reports()).toEqual(expected), { timeout: 10000 });
    try {
      // 会話本文に混ざった同じ文字列は拾わない
      appendFileSync(log, 'Surfacing tool confirmation: "Bash" at step 1\n');
      ask(2);
      await expectReports(["waiting_input true"]);
      answer(2, true);
      await expectReports(["waiting_input true", "working false"]);
      ask(6);
      await expectReports(["waiting_input true", "working false", "waiting_input true"]);
      answer(6, false);
      await expectReports(["waiting_input true", "working false", "waiting_input true", "waiting_input false"]);
      ask(9);
      await vi.waitFor(() => expect(reports()).toHaveLength(5), { timeout: 10000 });
      write("input_loop.go:929", 'Interrupt cleared pending tool confirmation: "Bash"');
      await vi.waitFor(() => expect(reports().slice(4)).toEqual(["waiting_input true", "waiting_input false"]), {
        timeout: 10000,
      });
    } finally {
      watcher.kill();
    }
  }, 60000);

  it("子会話・未知のイベント・Issue Deck 外は通知しない", () => {
    expect(notify("Stop", { rootConversationId: "parent" })).toBe("");
    expect(notify("Unknown")).toBe("");
    delete env.ISSUE_DECK_AGENT;
    expect(notify("Stop")).toBe("");
  });
});
