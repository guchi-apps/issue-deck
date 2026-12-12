import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { parseGitLogPatch } from "../src/lib/privacy/git-log";

const scriptsDir = dirname(fileURLToPath(import.meta.url));

// Mac miniでPATHが短いとmacOS標準のbash 3.2が選ばれる。3.2は`$x）`の全角文字まで変数名と
// 解釈し、`set -u`のもとでは`unbound variable`で落ちるため、`${x}）`と書く（#6218）。
describe("公開情報の点検スクリプト", () => {
  it.each([
    "install-privacy-git-hook.sh",
    "privacy-scan-git-history.sh",
    "git-hooks/privacy-pre-push.sh",
  ])("%s は全角文字の直前の変数を波括弧で囲む", (name) => {
    const lines = readFileSync(join(scriptsDir, name), "utf8").split("\n");
    const offending = lines.filter((line) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7f]/.test(line));
    expect(offending).toEqual([]);
  });
});

describe("大きいコミットの分割（privacy-split-patch.awk）", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const fileDiff = (path) =>
    `diff --git a/${path} b/${path}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,2 @@\n+架空の行 ${path}\n+second line\n`;
  const patch = `\x01${sha}\n件名\n\n本文\n\x02\n${["a.txt", "b.txt", "c.txt"].map(fileDiff).join("")}`;

  it("分けても、照合する行は分ける前と同じになる", () => {
    const dir = mkdtempSync(join(tmpdir(), "privacy-split-"));
    try {
      writeFileSync(join(dir, "patch"), patch);
      execFileSync(
        "awk",
        ["-v", `dir=${dir}`, "-v", "max=150", "-f", join(scriptsDir, "lib/privacy-split-patch.awk"), join(dir, "patch")],
        { env: { ...process.env, LC_ALL: "C" } },
      );
      const parts = readdirSync(dir).filter((name) => name !== "patch").sort();
      expect(parts.length).toBe(3);
      const lines = parts.flatMap((name) => parseGitLogPatch(readFileSync(join(dir, name), "utf8")));
      expect(lines).toEqual(parseGitLogPatch(patch));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
