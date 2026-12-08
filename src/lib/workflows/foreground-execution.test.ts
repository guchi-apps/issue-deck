import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 無人の修復ワークフローは、応答の終了が実行の終了になる。エージェントがテストを
// バックグラウンドへ回して通知を待つと、コミット・push・報告をしないままsuccessで終わり、
// フォールバックで確認待ちになる（#6134。guchi-apps/quiz-liveで2回起きた）。
const WORKFLOWS = [
  "reusable-claude-ci-fix.yml",
  "reusable-claude-review-fix.yml",
  "reusable-claude-conflict-resolve.yml",
  "reusable-claude-pr-repair.yml",
] as const;

function readClaudeStep(name: string): string {
  const source = readFileSync(join(process.cwd(), ".github", "workflows", name), "utf8");
  const step = source
    .split(/\n {6}- name: /)
    .filter((block) => block.includes("uses: anthropics/claude-code-action@"));
  expect(step, name).toHaveLength(1);
  return step[0] as string;
}

describe("修復ワークフローの前面実行", () => {
  it.each(WORKFLOWS)("%s はバックグラウンドへ逃がせず、長い検証を前面で待てる", (name) => {
    const step = readClaudeStep(name);

    expect(step).toContain('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1"');
    expect(step).toContain('--disallowedTools "Monitor,ScheduleWakeup"');
    // バックグラウンドを無効にしたまま既定（2分）に戻すと、長いテストが打ち切られる
    expect(step).toContain('BASH_DEFAULT_TIMEOUT_MS: "600000"');
    expect(step).toContain('BASH_MAX_TIMEOUT_MS: "1800000"');
  });
});
