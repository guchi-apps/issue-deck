import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/** DeepSeekのセッションで、シェルの展開を含むコマンドを拒否するフックの確認。値はすべて架空。 */

const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), "deepseek-bash-guard-hook.py");

function decide(command) {
  const out = execFileSync("python3", [hook], {
    encoding: "utf8",
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    env: { PATH: process.env.PATH, ANTHROPIC_AUTH_TOKEN: "dummy-token-value" },
  });
  return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : "pass";
}

describe("deepseek-bash-guard-hook.py", () => {
  it.each([
    "/opt/deck/scripts/submit-plan.sh - <<EOF\n$ANTHROPIC_AUTH_TOKEN\nEOF",
    "/opt/deck/scripts/submit-plan.sh - <<EOF\n本文\nEOF",
    "git commit -F - <<-END\n\t${ANTHROPIC_AUTH_TOKEN}\n\tEND",
    'gh issue comment 1 --body "$ANTHROPIC_AUTH_TOKEN"',
    "gh issue comment 1 --body $ANTHROPIC_AUTH_TOKEN",
    "git commit -m `printenv ANTHROPIC_AUTH_TOKEN`",
    "git commit -F - <\\\n<EOF\n$ANTHROPIC_AUTH_TOKEN\nEOF",
    "# it's a comment\ngit commit -m \"$ANTHROPIC_AUTH_TOKEN\"",
    "git commit -F - <<'EOF'\n本文\nEOF\ngit commit -m \"$ANTHROPIC_AUTH_TOKEN\"",
    "echo \\ #$ANTHROPIC_AUTH_TOKEN",
    "echo \\;#$ANTHROPIC_AUTH_TOKEN",
    "echo \\ \\\n#$ANTHROPIC_AUTH_TOKEN",
  ])("拒否する: %s", (command) => {
    expect(decide(command)).toBe("deny");
  });

  it.each([
    "/opt/deck/scripts/submit-plan.sh - <<'EOF'\n`code` と $HOME\nEOF",
    'git commit --author="Claude Code <claude-code@example.com>" -F - <<\'EOF\'\n$x\nEOF',
    "gh pr create --title '修正' --body-file - <<\"EOF\"\n## $x\nEOF",
    "git log --grep='fix$' --oneline",
    "gh issue view 1 \\\n  --json title",
    "echo \\  # $HOME はコメント",
  ])("通す: %s", (command) => {
    expect(decide(command)).toBe("pass");
  });
});
