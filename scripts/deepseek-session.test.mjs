import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * DeepSeekでローカルの実装セッションを起こす部品（`scripts/lib/deepseek-session.sh`。#6289）の確認。
 * 隔離（読めないもの・届かない通信先）は`deepseek-sandbox.test.mjs`が見る。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lib = path.join(repoRoot, "scripts/lib/deepseek-session.sh");
let workDir;

function bash(script, env = {}) {
  return execFileSync("bash", ["-c", `set -euo pipefail; dispatch_env_value() { :; }; source "${lib}"; ${script}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: "/home/tester", ...env },
  });
}

beforeAll(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "deepseek-session-"));
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe("deepseek-session.sh", () => {
  it("deepseek-で始まるモデルだけをDeepSeekとみなす", () => {
    expect(bash('deepseek_session_is_model deepseek-v4-pro && echo yes || echo no').trim()).toBe("yes");
    expect(bash('deepseek_session_is_model opus && echo yes || echo no').trim()).toBe("no");
    expect(bash('deepseek_session_is_model "" && echo yes || echo no').trim()).toBe("no");
  });

  it("ランチャーの対応は`# issue-deck-deepseek: 1`の行で判定する", () => {
    const supported = path.join(workDir, "supported.sh");
    const unsupported = path.join(workDir, "unsupported.sh");
    writeFileSync(supported, "#!/usr/bin/env bash\n# issue-deck-deepseek: 1\nexec claude\n");
    writeFileSync(unsupported, "#!/usr/bin/env bash\nexec claude --permission-mode acceptEdits\n");
    const check = (file) => bash(`deepseek_session_launcher_supported "${file}" && echo yes || echo no`).trim();
    expect(check(supported)).toBe("yes");
    expect(check(unsupported)).toBe("no");
    expect(check(path.join(workDir, "missing.sh"))).toBe("no");
    // issue-deck自身の2つのランチャーは対応を宣言している
    expect(check(path.join(repoRoot, "scripts/start-issue.sh"))).toBe("yes");
    expect(check(path.join(repoRoot, "scripts/generic-start-issue.sh"))).toBe("yes");
  });
});
