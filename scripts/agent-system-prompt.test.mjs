import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// 起動フラグで足すシステムプロンプト（#6215）。文面の正は`scripts/lib/agent-language.sh`
const LIB = "scripts/lib/agent-language.sh";

function bash(script) {
  const r = spawnSync("bash", ["-c", `set -euo pipefail\nsource ${LIB}\n${script}`], {
    encoding: "utf8",
  });
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  return r.stdout;
}

const constant = (name) => bash(`printf '%s' "$${name}"`);

describe("--append-system-prompt の組み立て", () => {
  it("2回渡すと後勝ちになるため、複数の指示を1本にまとめる", () => {
    const out = bash(`
claude() { echo "--append-system-prompt"; }
CLAUDE_EXTRA_ARGS=(--name x)
append_language_system_prompt
append_privacy_system_prompt
append_pr_system_prompt
printf '%s\\0' "\${CLAUDE_EXTRA_ARGS[@]}"
`);
    const argv = out.split("\0").slice(0, -1);
    expect(argv.slice(0, 3)).toEqual(["--name", "x", "--append-system-prompt"]);
    expect(argv).toHaveLength(4);
    for (const name of [
      "AGENT_LANGUAGE_SYSTEM_PROMPT",
      "AGENT_PRIVACY_SYSTEM_PROMPT",
      "AGENT_PR_SYSTEM_PROMPT",
    ]) {
      expect(argv[3]).toContain(constant(name));
    }
  });
});

describe("公開リポジトリへ書かない情報の指示", () => {
  const rule = constant("AGENT_PRIVACY_SYSTEM_PROMPT");
  const prompts = ["scripts/prompts", ".github/prompts"]
    .flatMap((dir) =>
      readdirSync(dir)
        .filter((name) => name.endsWith(".md"))
        .map((name) => join(dir, name)),
    )
    .filter((path) => readFileSync(path, "utf8").includes("\n## 出力言語\n"));

  it("出力言語の節を持つプロンプトがある", () => {
    expect(prompts.length).toBeGreaterThan(0);
  });

  it.each(prompts)("%s に起動フラグと同じ文面がある", (path) => {
    expect(readFileSync(path, "utf8")).toContain(`## 公開リポジトリへ書かない情報\n\n${rule}\n`);
  });
});

describe("担当ブランチへのorigin/develop取り込みの指示（#6893）", () => {
  it("AGENT_PR_SYSTEM_PROMPT は決まった入口からの取り込みだけを許可し、直接マージとPRマージは禁じる", () => {
    const prompt = constant("AGENT_PR_SYSTEM_PROMPT");
    expect(prompt).toContain("agent-own-branch.sh merge-develop");
    expect(prompt).toContain("競合したときは自動で中止して元に戻る");
    expect(prompt).toContain("`main`や`develop`への直接マージ・`gh pr merge`によるPRのマージは対象外");
  });
});
