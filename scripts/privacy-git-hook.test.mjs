import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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
