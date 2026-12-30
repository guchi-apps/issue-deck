import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// レビューの判定で付けた確認待ちが、再レビューの「問題なし」で外れること、人が付けたもの・
// 別の理由・別のPRによるものは残ることを（#6630）、ワークフローに書かれたスクリプトそのものを
// 状態（ラベル・イベント・コメント）を持つ偽の gh で順に動かして確かめる。
const SOURCE = readFileSync(
  join(process.cwd(), ".github/workflows/reusable-claude-review-develop.yml"),
  "utf8",
);

function stepScript(name: string): string {
  const lines = SOURCE.split(`      - name: ${name}\n`)[1].split("        run: |\n")[1].split("\n");
  const end = lines.findIndex((line) => line !== "" && !line.startsWith("          "));
  return lines
    .slice(0, end === -1 ? undefined : end)
    .map((line) => line.slice(10))
    .join("\n");
}

function envScript(key: string): string {
  const match = SOURCE.match(new RegExp(`^  ${key}: \\|\\n((?:    .*\\n|\\n)+)`, "m"));
  if (!match) throw new Error(`${key}が見つかりません`);
  return match[1].replace(/^ {4}/gm, "");
}

// Issue 10のラベル・イベント・コメントと、PRごとのコメントを state.json に持つ。書くたびに1秒進む
const FAKE_GH = `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const file = process.env.STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const values = (name) => args.flatMap((arg, i) => (arg === name ? [args[i + 1]] : []));
const out = (value) => {
  const jq = values("--jq")[0];
  if (!jq) return process.stdout.write(JSON.stringify(value));
  const r = spawnSync("jq", ["-r", jq], { input: JSON.stringify(value), encoding: "utf8" });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.status);
};
const now = () => new Date(Date.UTC(2026, 0, 1) + state.clock++ * 1000).toISOString().replace(".000", "");
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const labels = () => state.labels.map((name) => ({ name }));
const command = args.slice(0, 2).join(" ");
if (command === "label list") out(state.defined.map((name) => ({ name })));
else if (command === "issue view") out({ labels: labels(), comments: state.issue });
else if (command === "pr view") out({ comments: state.pr, merged: false });
else if (command === "issue edit") {
  const at = now();
  for (const name of values("--remove-label")) state.labels = state.labels.filter((label) => label !== name);
  for (const name of values("--add-label")) {
    if (state.labels.includes(name)) continue;
    state.labels.push(name);
    state.events.push({ event: "labeled", label: { name }, created_at: at, actor: { login: "github-actions[bot]" } });
  }
  if (state.onRemove && values("--remove-label").includes("00.check-user")) {
    state.issue.push({ ...state.onRemove, created_at: now() });
    state.onRemove = null;
  }
  save();
} else if (command === "issue comment") {
  state.issue.push({ id: state.clock, user: { login: "github-actions[bot]", type: "Bot" }, body: values("--body")[0], created_at: now() });
  save();
} else if (args[0] === "api") {
  const path = args.find((arg) => arg.startsWith("repos/"));
  if (path.endsWith("/issues/10/labels")) out(labels());
  else if (path.endsWith("/issues/10/events")) out(state.events);
  else if (path.includes("/issues/10/comments")) out(state.issue);
  else if (/\\/issues\\/\\d+\\/comments/.test(path)) out(state.pr);
  else if (path.endsWith("/contents/.github/workflows/claude-review-fix.yml")) out({});
  else process.exit(1);
}
`;

type Comment = { id?: number; user: { login: string; type: string }; body: string; created_at: string };
type State = {
  clock: number;
  defined: string[];
  labels: string[];
  events: { event: string; label: { name: string }; created_at: string; actor: { login: string } }[];
  issue: Comment[];
  pr: Comment[];
  /** 確認待ちを外した直後に割り込むコメント */
  onRemove: Omit<Comment, "created_at"> | null;
};

const ALL_LABELS = [
  "00.check-user",
  "01.check-plan",
  "01.check-input",
  "01.check-merge",
  "01.check-blocked",
  "01.check-answered",
];
const HELD = ["00.check-user", "01.check-merge"];

describe("レビューの判定で付いた確認待ち", () => {
  let dir: string;
  let statePath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "review-hold-"));
    statePath = join(dir, "state.json");
    writeFileSync(join(dir, "gh"), FAKE_GH);
    chmodSync(join(dir, "gh"), 0o755);
    write({ clock: 0, defined: ALL_LABELS, labels: [], events: [], issue: [], pr: [], onRemove: null });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const read = (): State => JSON.parse(readFileSync(statePath, "utf8"));
  const write = (state: State) => writeFileSync(statePath, JSON.stringify(state));
  const at = (state: State) =>
    new Date(Date.UTC(2026, 0, 1) + state.clock++ * 1000).toISOString().replace(".000", "");

  function step(name: string, env: Record<string, string>): void {
    const result = spawnSync("bash", ["-e", "-c", stepScript(name)], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        STATE: statePath,
        GITHUB_OUTPUT: join(dir, "output"),
        MARK_WRITERS_SH: envScript("MARK_WRITERS_SH"),
        REVIEW_HOLD_SH: envScript("REVIEW_HOLD_SH"),
        CODEX_TRUSTED_COMMENTS_JQ: ".[] | .body",
        GH_REPO: "someone/sample",
        GITHUB_SERVER_URL: "https://example.com",
        GITHUB_REPOSITORY: "someone/sample",
        GITHUB_RUN_ID: "1",
        ISSUE_NUMBER: "10",
        PR_NUMBER: "19",
        HEAD_SHA: "abc",
        RISKY: "false",
        REASONS: "",
        ALREADY_CHECK_USER: "false",
        REVIEW_RESULT: "skipped",
        REVIEW_EXECUTED: "",
        REVIEW_AUTO_FIX: "false",
        CODEX_FAILURE_REASON: "",
        ...env,
      },
    });
    expect(result.status, result.stderr).toBe(0);
  }

  const hold = (verdict: string, env: Record<string, string> = {}) =>
    step("マージ保留の判定を反映する", {
      CODEX_REVIEW_RESULT: "success",
      CODEX_VERDICT_INPUT: verdict,
      ...env,
    });
  const codexFailed = () => hold("", { CODEX_REVIEW_RESULT: "failed", CODEX_FAILURE_REASON: "時間切れ" });
  const release = (env: Record<string, string> = {}) =>
    step("レビューの保留で付けた確認待ちを外す", {
      CODEX_REVIEW_RESULT: "success",
      CODEX_VERDICT: "lgtm",
      ...env,
    });
  /** 再レビューが「問題なし」のときの1回ぶん（保留の判定 → 解除） */
  function lgtm(): string[] {
    hold("lgtm");
    release();
    return read().labels;
  }
  function label(name: string, login: string): void {
    const state = read();
    state.labels.push(name);
    state.events.push({ event: "labeled", label: { name }, created_at: at(state), actor: { login } });
    write(state);
  }
  function unlabelAll(): void {
    write({ ...read(), labels: [] });
  }
  function botComment(body: string): void {
    const state = read();
    state.issue.push({ user: { login: "issue-deck[bot]", type: "Bot" }, body, created_at: at(state) });
    write(state);
  }

  it.each(["changes-requested", "needs-check"])("Codexの%sの後に問題なしなら外す", (verdict) => {
    hold(verdict);
    expect(read().labels).toEqual(HELD);
    expect(lgtm()).toEqual([]);
  });

  it("要修正が続いてから問題なしになっても外し、印のコメントは重ねない", () => {
    hold("changes-requested");
    const comments = read().issue.length;
    hold("changes-requested", { ALREADY_CHECK_USER: "true" });
    expect(read().issue).toHaveLength(comments);
    expect(lgtm()).toEqual([]);
  });

  it("外した後にもう一度要修正になっても、次の問題なしで外す", () => {
    hold("changes-requested");
    lgtm();
    hold("changes-requested");
    expect(read().labels).toEqual(HELD);
    expect(lgtm()).toEqual([]);
  });

  it("Codexレビューの失敗（01.check-blocked）の後に問題なしなら外す", () => {
    codexFailed();
    expect(read().labels).toEqual(["00.check-user", "01.check-blocked"]);
    expect(lgtm()).toEqual([]);
  });

  it("要修正とCodexレビューの失敗が続いた後でも外す", () => {
    hold("changes-requested");
    codexFailed();
    hold("changes-requested");
    expect(lgtm()).toEqual([]);
  });

  it.each([
    ["Codexレビュー失敗を通知してマージを保留する", {}],
    ["自動レビュー失敗をPRに通知する", {}],
  ])("「%s」で付いた確認待ちも外す", (name, env) => {
    step(name, env);
    expect(read().labels).toEqual(["00.check-user", "01.check-blocked"]);
    expect(lgtm()).toEqual([]);
  });

  it("Claudeの要修正で付いたものは、印だけのコメントを残し、Claudeの問題なしで外す", () => {
    const claude = { REVIEW_RESULT: "success", REVIEW_EXECUTED: "true", CODEX_REVIEW_RESULT: "skipped", CODEX_VERDICT: "" };
    const state = read();
    const user = { login: "claude[bot]", type: "Bot" };
    state.issue.push({ user, body: "<!-- issue-deck-review-verdict:merge-blocked sha=abc -->", created_at: at(state) });
    write(state);
    hold("", claude);
    expect(read().labels).toEqual(HELD);
    expect(read().issue.at(-1)?.body).toContain("<!-- issue-deck-review-hold pr=19 label=01.check-merge kind=new -->");

    release({ ...claude, HEAD_SHA: "def" });
    expect(read().labels).toEqual(HELD);
    const next = read();
    next.pr.push({ user, body: "<!-- issue-deck-review-verdict:lgtm sha=def -->", created_at: at(next) });
    write(next);
    release({ ...claude, HEAD_SHA: "def" });
    expect(read().labels).toEqual([]);
  });

  it("前の回の重なりの印は、次の保留の解除を妨げない", () => {
    hold("changes-requested");
    botComment("<!-- issue-deck-review-hold-overlap -->");
    unlabelAll();
    hold("changes-requested");
    expect(lgtm()).toEqual([]);
  });

  it.each([
    ["true", "自動で外れ"],
    ["false", "自動では外れません"],
  ])("enable-auto-merge: %s の保留コメントは実際の動きを伝える（#6643）", (enabled, text) => {
    const state = read();
    const user = { login: "claude[bot]", type: "Bot" };
    state.issue.push({ user, body: "<!-- issue-deck-review-verdict:merge-blocked sha=abc -->", created_at: at(state) });
    write(state);
    hold("", {
      REVIEW_RESULT: "success",
      REVIEW_EXECUTED: "true",
      CODEX_REVIEW_RESULT: "skipped",
      ENABLE_AUTO_MERGE: enabled,
    });
    expect(read().issue.at(-1)?.body).toContain(text);
  });

  it("理由ラベルが定義されていないリポジトリでも外す", () => {
    write({ ...read(), defined: ["00.check-user"] });
    hold("changes-requested");
    expect(read().labels).toEqual(["00.check-user"]);
    expect(lgtm()).toEqual([]);
  });

  describe("次の自動修正へ渡すとき（#6636）", () => {
    const fixable = () => {
      const state = read();
      state.pr.push({
        user: { login: "github-actions[bot]", type: "Bot" },
        body: "<!-- issue-deck-review-verdict:changes-requested sha=abc -->\n<!-- issue-deck-review-autofix:ok sha=abc -->",
        created_at: at(state),
      });
      write(state);
    };
    const handoff = () => hold("changes-requested", { REVIEW_AUTO_FIX: "true" });

    it("前のコミットのレビュー保留で付けた確認待ちは外して渡す", () => {
      hold("changes-requested");
      expect(read().labels).toEqual(HELD);
      fixable();
      handoff();
      expect(read().labels).toEqual([]);
      expect(read().issue.at(-1)?.body).toContain("issue-deck-review-fix:handoff sha=abc");
    });

    it("人が付けた確認待ちは残して渡さない", () => {
      label("00.check-user", "someone");
      fixable();
      handoff();
      expect(read().labels).toContain("00.check-user");
      expect(read().issue.map((comment) => comment.body).join()).not.toContain("review-fix:handoff");
    });
  });

  describe("外さない", () => {
    it("レビューが省略され、問題なしの判定が無い", () => {
      hold("changes-requested");
      release({ CODEX_REVIEW_RESULT: "skipped", CODEX_VERDICT: "" });
      expect(read().labels).toEqual(HELD);
    });

    it("人が先に付けていた", () => {
      label("00.check-user", "someone");
      hold("changes-requested");
      expect(lgtm()).toEqual(HELD);
    });

    it("人が付け直した", () => {
      hold("changes-requested");
      unlabelAll();
      label("00.check-user", "someone");
      label("01.check-merge", "someone");
      expect(lgtm()).toEqual(HELD);
    });

    it("別の処理が付け直した", () => {
      hold("changes-requested");
      unlabelAll();
      label("00.check-user", "github-actions[bot]");
      label("01.check-merge", "github-actions[bot]");
      expect(lgtm()).toEqual(HELD);
    });

    it("別の理由（質問）に替わった", () => {
      hold("changes-requested");
      write({ ...read(), labels: ["00.check-user", "01.check-input"] });
      expect(lgtm()).toEqual(["00.check-user", "01.check-input"]);
    });

    it("別のPRが付けた", () => {
      hold("changes-requested", { PR_NUMBER: "190" });
      expect(lgtm()).toEqual(HELD);
    });

    it("別のPRの保留が重なった", () => {
      hold("changes-requested");
      hold("changes-requested", { PR_NUMBER: "20" });
      expect(lgtm()).toEqual(HELD);
    });

    it("機械的リスク判定にも該当していた", () => {
      hold("changes-requested", { RISKY: "true", REASONS: "- 認証" });
      expect(lgtm()).toEqual(HELD);
    });

    it("機械的リスク判定の保留が後から重なった", () => {
      hold("changes-requested");
      hold("lgtm", { RISKY: "true", REASONS: "- 認証" });
      expect(lgtm()).toEqual(HELD);
    });

    it("自動マージの失敗が後から重なった", () => {
      hold("changes-requested");
      step("自動マージ失敗をPRに通知する", {});
      expect(lgtm()).toEqual(HELD);
    });

    it("停止の確認待ちに、セッションの停滞など別の自動投稿が続いた", () => {
      codexFailed();
      botComment("セッションが停滞しています");
      expect(lgtm()).toEqual(["00.check-user", "01.check-blocked"]);
    });

    it("質問・秘密値待ちが後から重なった（理由ラベルは01.check-mergeのまま・#6643）", () => {
      hold("changes-requested");
      botComment("<!-- issue-deck-review-hold-overlap -->");
      expect(lgtm()).toEqual(HELD);
    });

    it("外している間に質問が重なったら戻す", () => {
      hold("changes-requested");
      const user = { login: "issue-deck[bot]", type: "Bot" };
      write({ ...read(), onRemove: { user, body: "<!-- issue-deck-review-hold-overlap -->" } });
      expect(lgtm()).toEqual(HELD);
    });

    it("外している間に別のPRの保留が記録されたら戻す", () => {
      hold("changes-requested");
      const body = "<!-- issue-deck-review-hold pr=20 label=01.check-merge kind=kept -->";
      write({ ...read(), onRemove: { user: { login: "github-actions[bot]", type: "Bot" }, body } });
      expect(lgtm()).toEqual(HELD);
    });
  });
});
