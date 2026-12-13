// DeepSeekで起こし直すと会話を引き継がないため、使い回すworktreeでは「前の作業を確かめる」段落が
// 起動指示に足されることを固定する（#6311）。実物のClaude Code・tmux・GitHub・issue-deckは使えないので、
// 引数を出力するだけの偽の`claude`と、`private`とキーを返す偽の`gh`・`curl`をPATHの先頭へ置く。

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const runScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "run-issue-session.sh");

// 実シェルの起動スクリプトを動かすため、並列実行で負荷が高いCIでは既定の5秒を超えうる。
// execFileSyncのtimeoutと同じ60秒にそろえる。
const TEST_TIMEOUT_MS = 60_000;

let workDir;

beforeEach(() => {
  workDir = realpathSync(mkdtempSync(path.join(tmpdir(), "deepseek-relaunch-")));
  for (const dir of ["bin", "cwd", "state"]) mkdirSync(path.join(workDir, dir));
  const fake = (name, body) =>
    writeFileSync(path.join(workDir, "bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  fake("claude", 'echo "FAKE-CLAUDE-ARGS: $*"');
  fake("tmux", 'if [[ "$1" == "display-message" ]]; then echo "issue-deck-issue-69"; fi');
  fake("gh", 'if [[ "$*" == *".private"* ]]; then echo false; fi');
  fake("curl", `echo '{"key":"sk-test"}'`);
  writeFileSync(path.join(workDir, "prompt.md"), "prompt\n");
  writeFileSync(
    path.join(workDir, "dispatch.env"),
    "APP_BASE_URL=http://127.0.0.1:9\nDISPATCH_SECRET=dummy\n",
  );
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function runLauncher(resume) {
  return execFileSync("bash", [runScript, "69", "0", path.join(workDir, "prompt.md")], {
    cwd: path.join(workDir, "cwd"),
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: `${path.join(workDir, "bin")}:${process.env.PATH}`,
      HOME: workDir,
      TMUX: "/fake",
      ISSUE_DECK_DEV_SERVER: "0",
      ISSUE_DECK_REPO_SLUG: "guchi-apps/issue-deck",
      ISSUE_DECK_WORKTREE_BASE: path.join(workDir, "wt"),
      ISSUE_DECK_SESSION_STATE_DIR: path.join(workDir, "state"),
      ISSUE_DECK_DISPATCH_ENV: path.join(workDir, "dispatch.env"),
      ISSUE_DECK_NOTIFY_ENV: path.join(workDir, "notify.env"),
      ISSUE_DECK_CLAUDE_MODEL: "deepseek-flash",
      ISSUE_DECK_CLAUDE_RESUME: resume,
    },
  });
}

describe("DeepSeekで起こし直すときの起動指示", () => {
  it("使い回すworktreeでは、前の作業を確かめてから続けるよう足す", () => {
    const output = runLauncher("1");
    expect(output).toContain("FAKE-CLAUDE-ARGS:");
    expect(output).toContain("済んでいる作業はやり直さず");
    expect(output).not.toContain("--continue");
  }, TEST_TIMEOUT_MS);

  it("worktreeを新規に作った起動では足さない", () => {
    expect(runLauncher("0")).not.toContain("済んでいる作業はやり直さず");
  }, TEST_TIMEOUT_MS);
});
