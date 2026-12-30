import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// 自動マージの予約失敗で付いた確認待ちだけを外し、別の理由の確認待ちは残すことを、
// ワークフローに書かれたスクリプトそのものを偽の gh で動かして確かめる。
const SOURCE = readFileSync(
  join(process.cwd(), ".github/workflows/reusable-claude-review-develop.yml"),
  "utf8",
);

function stepScript(name: string): string {
  const step = SOURCE.split(`      - name: ${name}\n`)[1];
  const lines = step.split("        run: |\n")[1].split("\n");
  const end = lines.findIndex((line) => line !== "" && !line.startsWith("          "));
  return lines
    .slice(0, end === -1 ? undefined : end)
    .map((line) => line.slice(10))
    .join("\n");
}

/** ワークフロー直下の`env:`に置いた、保留の印を扱うシェル関数（#6630） */
const REVIEW_HOLD_SH = SOURCE.split("  REVIEW_HOLD_SH: |\n")[1].split("\njobs:\n")[0].replace(/^ {4}/gm, "");

const FAKE_GH = `#!/usr/bin/env bash
echo "$*" >> "$FIXTURES/calls"
jq_expr=""; args=("$@")
for ((i = 0; i < $#; i++)); do [ "\${args[i]}" != "--jq" ] || jq_expr="\${args[i+1]}"; done
case "$*" in
  "issue edit"*"--remove-label"*) [ ! -f "$FIXTURES/onRemove" ] || cp "$FIXTURES/onRemove" "$FIXTURES/comments"; exit 0 ;;
  "issue comment"* | "issue edit"* | "pr comment"*) exit 0 ;;
  *"/labels"*) file=labels ;;
  *"/events"*) file=events ;;
  *"/comments"*) file=comments ;;
  *"/actions/runs"*) file=runs ;;
  "issue view"*) file=issue ;;
  "label list"*) file=labels ;;
  *) exit 0 ;;
esac
jq -r "$jq_expr" "$FIXTURES/$file"
`;

const BOT = "github-actions[bot]";
const MARKER = "<!-- issue-deck-auto-merge-failed pr=19 -->";
type Fixture = {
  labels: string[];
  labeledBy: string;
  labeledAt: string;
  comments: { login: string; body: string; at: string }[];
  ci: string | null;
};
const failedOnce: Fixture = {
  labels: ["50.feature", "00.check-user", "01.check-merge"],
  labeledBy: BOT,
  labeledAt: "2026-12-28T12:58:06Z",
  comments: [{ login: BOT, body: `理由\n${MARKER}`, at: "2026-12-28T12:58:07Z" }],
  ci: "success",
};

describe("自動マージの予約失敗で付いた確認待ち", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "auto-merge-hold-"));
    writeFileSync(join(dir, "gh"), FAKE_GH);
    chmodSync(join(dir, "gh"), 0o755);
    writeFileSync(join(dir, "calls"), "");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run(step: string, fixture: Fixture): string {
    const labels = fixture.labels.map((name) => ({ name }));
    const files = {
      labels,
      issue: { labels },
      events: [
        {
          event: "labeled",
          label: { name: "00.check-user" },
          created_at: fixture.labeledAt,
          actor: { login: fixture.labeledBy },
        },
      ],
      comments: fixture.comments.map(({ login, body, at }) => ({ user: { login }, body, created_at: at })),
      runs: { workflow_runs: [{ name: "CI", conclusion: fixture.ci }] },
    };
    for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(value));
    const result = spawnSync("bash", ["-e", "-c", stepScript(step)], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        FIXTURES: dir,
        REVIEW_HOLD_SH,
        GH_REPO: "someone/sample",
        ISSUE_NUMBER: "10",
        PR_NUMBER: "19",
        HEAD_SHA: "abc",
        RISKY: "false",
        REASONS: "",
      },
    });
    expect(result.status, result.stderr).toBe(0);
    return readFileSync(join(dir, "calls"), "utf8");
  }
  const release = (change: Partial<Fixture> = {}) =>
    run("予約失敗で付けた確認待ちを外す", { ...failedOnce, ...change });
  const REMOVED = "issue edit 10 --remove-label 00.check-user --remove-label 01.check-merge";

  it("予約失敗で付いたものは、CIが成功していれば外す", () => {
    expect(release()).toContain(REMOVED);
  });

  it.each<[string, Partial<Fixture>]>([
    ["CIが失敗している", { ci: "failure" }],
    ["CIの結果が無い", { ci: null }],
    ["人が付け直した", { labeledBy: "someone", labeledAt: "2026-12-28T13:10:00Z" }],
    ["印より後に別の処理が付け直した", { labeledAt: "2026-12-28T13:10:00Z" }],
    ["印が無い", { comments: [{ login: BOT, body: "別の理由", at: "2026-12-28T12:58:07Z" }] }],
    ["印を書いたのがbotではない", { comments: [{ login: "someone", body: MARKER, at: "2026-12-28T12:58:07Z" }] }],
    [
      "別のPRの印しかない",
      { comments: [{ login: BOT, body: MARKER.replace("19", "190"), at: "2026-12-28T12:58:07Z" }] },
    ],
    ["別の理由で止まっている", { labels: ["00.check-user", "01.check-blocked"] }],
    ["別の理由も付いている", { labels: ["00.check-user", "01.check-merge", "01.check-input"] }],
    ["確認待ちが付いていない", { labels: ["50.feature"] }],
  ])("%sときは外さない", (_name, change) => {
    expect(release(change)).not.toContain("--remove-label");
  });

  it("外している間に別の理由が重なったら戻す", () => {
    const overlap = {
      id: 1,
      user: { login: BOT, type: "Bot" },
      body: "<!-- issue-deck-review-hold-overlap -->",
      created_at: "2026-12-28T13:00:00Z",
    };
    writeFileSync(join(dir, "onRemove"), JSON.stringify([overlap]));
    const calls = release();
    expect(calls).toContain(REMOVED);
    expect(calls).toContain("issue edit 10 --add-label 00.check-user");
  });

  it("予約失敗の通知は、自分で確認待ちを付けたときだけ印を残す", () => {
    expect(run("自動マージ失敗をPRに通知する", { ...failedOnce, labels: ["50.feature"] })).toContain(MARKER);
    writeFileSync(join(dir, "calls"), "");
    expect(run("自動マージ失敗をPRに通知する", failedOnce)).not.toContain(MARKER);
  });
});
