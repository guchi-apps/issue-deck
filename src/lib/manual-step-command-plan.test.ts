import { describe, expect, it } from "vitest";

import type { ManualStepToolContext } from "@/lib/manual-step-approval";
import { parseCommandPlan } from "@/lib/manual-step-command-plan";

const context: ManualStepToolContext = {
  cwd: "/home/user/apps/sample",
  home: "/home/user",
  sessionDir: "/home/user/apps/sample",
  tmpDir: "/tmp/sample-12",
  vpsTarget: "deploy@vps.example",
  repositoryFullName: "example/sample",
  issueNumber: 12,
};
const parse = (command: string, toolName = "Bash") => parseCommandPlan(toolName, { command }, context);
const wrap = (body: string) => `cat <<'MANUAL_STEP_PLAN'\n${body}\nMANUAL_STEP_PLAN`;
const plan = (items: unknown, summary: unknown = "サンプルを入れ替える") => parse(wrap(JSON.stringify({ summary, items }, null, 2)));
const restart = { title: "起動し直す", command: "pm2 restart sample" };

describe("操作の一覧の読み取り（#6760）", () => {
  it("承認の要る操作だけを、判定した影響と一緒に返す", () => {
    const result = plan([
      { title: "状態を見る", command: "git status" },
      { ...restart, when: "失敗した場合だけ", undo: "止める", times: 2 },
      { title: "予約を消す", command: "crontab -r" },
    ]);
    expect(result).toMatchObject({
      kind: "plan",
      summary: "サンプルを入れ替える",
      items: [
        { command: "pm2 restart sample", condition: "失敗した場合だけ", undo: "止める", maxUses: 2 },
        // 影響の表に当たらない操作を、影響なしに見せない
        { command: "crontab -r", maxUses: 1, impact: expect.arrayContaining(["影響を確かめられない操作です"]) },
      ],
    });
  });

  it("承認の要る操作が無ければ、聞かずに進ませる", () => {
    expect(plan([{ title: "状態を見る", command: "git status" }])).toEqual({ kind: "nothing" });
  });

  it.each([
    ["普通のコマンド", "ls"],
    ["後ろに別のコマンド", `${wrap("{}")}\nrm x`],
    ["途中で終端", wrap("{}\nMANUAL_STEP_PLAN\nrm x")],
    ["展開される終端", wrap("{}").replace("'MANUAL_STEP_PLAN'", "MANUAL_STEP_PLAN")],
    ["出力先つき", wrap("{}").replace("cat ", "cat > x ")],
  ])("%sは一覧として扱わない", (_name, command) => {
    expect(parse(command)).toEqual({ kind: "none" });
  });

  it("別のツールの入力は一覧として扱わない", () => {
    expect(parse(wrap("{}"), "Monitor")).toEqual({ kind: "none" });
  });

  it.each([
    ["JSONではない", () => parse(wrap("{"))],
    ["nullの中身", () => parse(wrap("null"))],
    ["概要が無い", () => plan([restart], "")],
    ["操作が無い", () => plan([])],
    ["多すぎる", () => plan(Array.from({ length: 21 }, (_, i) => ({ ...restart, command: `pm2 restart s${i}` })))],
    ["空の行", () => plan([null])],
    ["文章が無い", () => plan([{ command: "pm2 restart sample" }])],
    ["回数が多すぎる", () => plan([{ ...restart, times: 6 }])],
    ["同じコマンド", () => plan([restart, restart])],
    ["中身の見えない一時ファイル", () => plan([{ title: "流す", command: "bash /tmp/sample-12/x.sh" }])],
  ])("%s一覧は理由を付けて差し戻す", (_name, run) => {
    expect(run()).toMatchObject({ kind: "invalid", reason: expect.stringContaining("操作の一覧を受け付けられません") });
  });
});
