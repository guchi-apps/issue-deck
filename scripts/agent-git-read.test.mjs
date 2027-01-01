import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "scripts/agent-git-read.py");
const lib = path.join(root, "scripts/lib/agent-allowed-tools.sh");
const dirs = [];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-read-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q", dir]);
  fs.writeFileSync(path.join(dir, "sample.txt"), "first line\nsecond line\n");
  execFileSync("git", ["add", "sample.txt"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], { cwd: dir });
  return dir;
}
function run(dir, ...args) {
  return spawnSync(script, args, { cwd: dir, encoding: "utf8" });
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("Gemini向けGit調査", () => {
  it("検索・履歴・ツリーを調べられる", () => {
    const dir = fixture();
    expect(run(dir, "grep", "-n", "first").stdout).toContain("sample.txt:1:first line");
    expect(run(dir, "blame", "-L", "1,1", "sample.txt").stdout).toContain("first line");
    expect(run(dir, "ls-tree", "-r", "--name-only", "HEAD").stdout.trim()).toBe("sample.txt");
  });
  it("外部プログラムの起動や作業ツリー外の読み取り、書き換えを拒否する", () => {
    const dir = fixture();
    for (const args of [
      ["grep", "-O", "first"], ["grep", "--open-files-in-pager=sh", "first"],
      ["grep", "--no-index", "first", "/tmp"], ["grep", "-f", "/tmp/pattern"],
      ["grep", "first", "../outside"], ["grep", "first", ":(top)sample.txt"],
      ["blame", "--contents", "/tmp/file", "sample.txt"], ["blame", "--output=/tmp/file", "sample.txt"],
      ["ls-tree", "--format=%(path)", "HEAD"], ["push", "origin"], ["merge", "HEAD"],
    ]) expect(run(dir, ...args).status, args.join(" ")).toBe(2);
  });
  it("Geminiの許可には絶対パスの専用入口だけが加わる", () => {
    const rules = execFileSync("bash", ["-c", 'source "$1"; agent_gemini_allowed_tools 123 /opt/issue-deck/scripts', "_", lib], { encoding: "utf8" });
    expect(rules).toContain("Bash(/opt/issue-deck/scripts/agent-git-read.py:*)");
    expect(rules).not.toContain("Bash(git grep:*)");
    expect(rules).not.toContain("Bash(git blame:*)");
    expect(rules).not.toContain("Bash(git ls-tree:*)");
    const cli = path.join(root, "scripts/lib/agent-cli.sh");
    const settings = execFileSync("bash", ["-c", 'source "$1"; agent_cli_build_gemini_args "$2" ""; printf "%s" "${AGENT_CLI_ARGS[4]}"', "_", cli, rules], { encoding: "utf8" });
    expect(JSON.parse(settings).permissions.allow).toContain("command(/opt/issue-deck/scripts/agent-git-read.py)");
  });
});
