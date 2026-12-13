import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * DeepSeekでローカルの実装セッションを起こす部品（`scripts/lib/deepseek-session.sh`。#6289）の確認。
 * 非公開の情報（個人設定・メモリ・共有知識・画像・`.env`）を読み込まない構成になっていることを見る。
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

  it("非公開の情報の読み取りを塞ぎ、計画ファイルの置き場（plans/）は塞がない", () => {
    const rules = bash("deepseek_session_disallowed_tools").split(",");
    expect(rules).toEqual(
      expect.arrayContaining([
        "Read(**/.env*)",
        "Read(~/apps/_docs/**)",
        "Read(~/.claude/CLAUDE.md)",
        "Read(~/.claude/projects/**)",
        "Read(~/.claude/skills/**)",
        "Bash(*fetch-issue-images.sh*)",
      ]),
    );
    expect(rules.some((rule) => rule.includes(".claude/plans"))).toBe(false);
    expect(rules).not.toContain("Read(~/.claude/**)");
    // 先頭`/`1つの絶対パスは相対扱いになって当たらない
    expect(rules.some((rule) => /^Read\(\/[^/]/.test(rule))).toBe(false);
  });

  it("ユーザー設定とMCPを読み込まない起動引数を返す", () => {
    expect(bash("deepseek_session_claude_args").trim().split("\n")).toEqual([
      "--setting-sources",
      "project,local",
      "--strict-mcp-config",
    ]);
  });

  it("接続先をDeepSeekへ向け、claude.aiの認証を外し、自動メモリと余分な通信を止める", () => {
    const out = bash(
      'deepseek_session_export_env deepseek-v4-pro sk-test; env | grep -E "^(ANTHROPIC|CLAUDE_CODE)_" | sort',
      { ANTHROPIC_API_KEY: "old", CLAUDE_CODE_OAUTH_TOKEN: "old" },
    );
    const env = Object.fromEntries(out.trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
      ANTHROPIC_AUTH_TOKEN: "sk-test",
      ANTHROPIC_MODEL: "deepseek-v4-pro",
      ANTHROPIC_SMALL_FAST_MODEL: "deepseek-flash",
      CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-flash",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  // 実測（#6289）: `--setting-sources`からuserを外しても、`~/.claude/CLAUDE.md`は親ディレクトリ
  // `/home/<user>`の`.claude/CLAUDE.md`として読み込まれた。worktreeより上の`CLAUDE.md`類は全部外す
  it("自動メモリを止め、worktreeより上のCLAUDE.md類と個人の~/.claudeを読み込まない設定を返す", () => {
    const fields = bash('deepseek_session_settings_fields /home/tester/apps/wt/issue-1');
    const settings = JSON.parse(`{${fields.trim().replace(/,$/, "")}}`);
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(settings.claudeMdExcludes).toEqual(
      expect.arrayContaining([
        "/home/tester/.claude/**",
        "/home/tester/apps/wt/issue-1/CLAUDE.local.md",
        "/home/tester/apps/wt/CLAUDE.md",
        "/home/tester/apps/CLAUDE.md",
        "/home/tester/CLAUDE.md",
        "/home/tester/.claude/**",
        "/CLAUDE.md",
      ]),
    );
    // worktree自身のCLAUDE.md（公開リポジトリの中身）は外さない
    expect(settings.claudeMdExcludes).not.toContain("/home/tester/apps/wt/issue-1/CLAUDE.md");
    // auto modeの環境の説明は、公開してよい一般的な文だけを渡す（ユーザー設定を読まないため）
    expect(settings.autoMode.environment.length).toBeGreaterThan(0);
  }, 30000);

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
