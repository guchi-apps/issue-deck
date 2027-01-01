import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "scripts/agent-file-type.py");
const lib = path.join(root, "scripts/lib/agent-allowed-tools.sh");
const dirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function run(cwd, args, env = {}) {
  return spawnSync(script, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Gemini向けファイル種別確認", () => {
  it("作業ツリー内と取得済み画像ディレクトリ内のファイル種別を確認できる", () => {
    const work = makeTempDir("file-type-work-");
    const images = makeTempDir("file-type-img-");
    fs.writeFileSync(path.join(work, "sample.txt"), "hello world\n");
    const imgPath = path.join(images, "sample.txt");
    fs.writeFileSync(imgPath, "image placeholder\n");

    const inWork = run(work, ["-b", "--mime-type", "sample.txt"], { ISSUE_DECK_IMAGE_DIR: images });
    expect(inWork.status).toBe(0);
    expect(inWork.stdout.trim()).toBe("text/plain");

    const inImg = run(work, ["-b", "--mime-type", imgPath], { ISSUE_DECK_IMAGE_DIR: images });
    expect(inImg.status).toBe(0);
    expect(inImg.stdout.trim()).toBe("text/plain");
  });

  it("危険なオプション・引数なし・許可範囲外パス・範囲外へのシンボリックリンクを拒否する", () => {
    const work = makeTempDir("file-type-work-");
    const outside = makeTempDir("file-type-out-");
    const images = makeTempDir("file-type-img-");
    const secretPath = path.join(outside, "secret.env");
    fs.writeFileSync(secretPath, "SECRET=dummy\n");
    fs.writeFileSync(path.join(work, "sample.txt"), "hello\n");
    fs.symlinkSync(secretPath, path.join(work, "link.env"));

    const env = { ISSUE_DECK_IMAGE_DIR: images };
    for (const args of [
      [],
      ["-C", "sample.txt"],
      ["-m", "sample.txt", "sample.txt"],
      ["-f", "sample.txt"],
      ["-S", "sample.txt"],
      ["-z", "sample.txt"],
      ["-b"],
      [secretPath],
      [path.relative(work, secretPath)],
      ["link.env"],
      ["--", "-b"],
    ]) {
      expect(run(work, args, env).status, args.join(" ")).toBe(2);
    }
  });

  it("Geminiの許可には絶対パスの定型スクリプトだけが加わり、生のfileは入らない", () => {
    const rules = execFileSync(
      "bash",
      ["-c", 'source "$1"; agent_gemini_allowed_tools 123 /opt/issue-deck/scripts', "_", lib],
      { encoding: "utf8" },
    ).split(",");
    expect(rules).toContain("Bash(/opt/issue-deck/scripts/fetch-issue-images.sh:*)");
    expect(rules).toContain("Bash(/opt/issue-deck/scripts/lib/issue-artifact.sh:*)");
    expect(rules).toContain("Bash(/opt/issue-deck/scripts/agent-file-type.py:*)");
    expect(rules).not.toContain("Bash(file:*)");
  });
});
