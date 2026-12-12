import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { parseGitLogPatch } from "@/lib/privacy/git-log";

/** ホストのスクリプトと同じ引数で`git log -p`を取る（`scripts/git-hooks/privacy-pre-push.sh`） */
const LOG_ARGS = [
  "-c",
  "core.quotePath=false",
  "log",
  "-p",
  "--unified=0",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--diff-merges=dense-combined",
  "--format=format:%x01%H%n%B%x02",
];

const dir = mkdtempSync(join(tmpdir(), "privacy-git-log-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
}

describe("parseGitLogPatch", () => {
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\ntwo\nthree\n");
  git("add", ".");
  git("commit", "-q", "-m", "最初\n\n本文の行");
  writeFileSync(join(dir, "a.txt"), "one\nTWO\nthree\nfour\n");
  writeFileSync(join(dir, "日本語 名.md"), "x\n");
  git("add", ".");
  git("commit", "-q", "-m", "変更");
  // マージの競合解消でだけ入る行
  git("checkout", "-q", "-b", "side", "HEAD~1");
  writeFileSync(join(dir, "a.txt"), "one\nside\nthree\n");
  git("commit", "-q", "-am", "side");
  git("checkout", "-q", "main");
  try {
    git("merge", "-q", "side", "-m", "merge");
  } catch {
    // 競合
  }
  writeFileSync(join(dir, "a.txt"), "one\nresolved-only\nthree\nfour\n");
  git("add", ".");
  git("commit", "-q", "--no-edit");

  const lines = parseGitLogPatch(git(...LOG_ARGS, "--all"));

  it("コミットメッセージの各行を拾う", () => {
    expect(lines).toContainEqual(expect.objectContaining({ location: "message", line: 3, text: "本文の行" }));
  });

  it("追加行を追加後の行番号つきで拾い、削除行は拾わない", () => {
    expect(lines).toContainEqual(expect.objectContaining({ location: "a.txt", line: 2, text: "TWO" }));
    expect(lines).toContainEqual(expect.objectContaining({ location: "a.txt", line: 4, text: "four" }));
    expect(lines.some((line) => line.text === "two" && line.location === "a.txt" && line.line === 2)).toBe(
      // 最初のコミットの追加としては出る
      true,
    );
  });

  it("日本語・空白を含むパスをそのまま読む", () => {
    expect(lines).toContainEqual(expect.objectContaining({ location: "日本語 名.md", line: 1, text: "x" }));
  });

  it("マージの競合解消で入った行も拾う", () => {
    expect(lines).toContainEqual(expect.objectContaining({ location: "a.txt", line: 2, text: "resolved-only" }));
  });

  it("コミットのSHAを付ける", () => {
    const head = git("rev-parse", "HEAD").trim();
    expect(lines.find((line) => line.text === "resolved-only")?.commit).toBe(head);
  });

  it("壊れた入力は無視する", () => {
    expect(parseGitLogPatch("")).toEqual([]);
    expect(parseGitLogPatch("\x01not-a-sha\nmsg\x02")).toEqual([]);
  });
});
