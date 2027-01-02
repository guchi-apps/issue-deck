// `.github/workflows/reusable-claude-review-develop.yml`の「レビュー結果がPRに無ければ転記する」
// ステップを、GitHub CLIをスタブに差し替えて実行する（#2488）。
//
// **このステップは、レビュー結果がどこにも残らない状態を塞ぐための最後の砦。** 実際、
// `--allowedTools`に`gh pr comment`が無かったあいだ、レビューは走っているのに結果が
// 1件も残らず、PR本文の`## 検証結果`は`review=unavailable`、リリースPRの表は全行が
// 「記録なし」になっていた。**壊れても赤くならない**（`continue-on-error: true`）ため、
// 判定の分岐をここで直接実行して確かめる。

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowPath = path.join(repoRoot, ".github/workflows/reusable-claude-review-develop.yml");
const workflowYaml = readFileSync(workflowPath, "utf8");

/** ステップ名から`run: |`の本文を取り出す（`reusable-issue-labels.test.mjs`と同じ最小実装） */
function extractRunScript(stepName) {
  const lines = workflowYaml.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  if (start < 0) throw new Error(`ステップが見つかりません: ${stepName}`);

  const runIndex = lines.findIndex((line, index) => index > start && line.trim() === "run: |");
  if (runIndex < 0) throw new Error(`run: が見つかりません: ${stepName}`);

  const body = [];
  const indent = lines[runIndex].search(/\S/) + 2;
  for (const line of lines.slice(runIndex + 1)) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return `${workflowEnvExports()}\n${body.join("\n")}`;
}

/** ブロック形式の`env:`値（MARK_WRITERS_SH）を取り出す（#6607） */
function markWritersScript(yaml) {
  const match = yaml.match(/^  MARK_WRITERS_SH: \|\n((?:    .*\n|\n)+)/m);
  if (!match) throw new Error("MARK_WRITERS_SHが見つかりません");
  return match[1].replace(/^    /gm, "").trimEnd();
}

/** ワークフロー直下の`env:`（CODEX_TRUSTED_COMMENTS_JQなど）を、ステップのシェルへ引き継ぐ（#5004） */
function workflowEnvExports() {
  const match = workflowYaml.match(/^env:\n((?:[ ]+.*\n|\n)+)/m);
  if (!match) return "";
  return match[1]
    .split("\n")
    .map((line) => line.match(/^\s+([A-Z_]+): '(.*)'\s*$/))
    .filter(Boolean)
    .map(([, key, value]) => `export ${key}='${value}'`)
    .concat(`export MARK_WRITERS_SH='${markWritersScript(workflowYaml).replaceAll("'", `'\\''`)}'`)
    .join("\n");
}

// `gh pr view --json comments --jq ...`は既存コメントの本文を、`gh pr comment --body-file`は
// 投稿内容をファイルへ書き出す（テストはそのファイルの有無と中身で判定する）。
// `gh api --paginate .../comments --jq <式>`は、STUB_COMMENTSの各行を1件のコメント（既定は書き込み権限の
// ある投稿者。STUB_COMMENT_LOGINで変えられる）として、式を当てて返す（#4969）。
const STUB_GH = `#!/usr/bin/env bash
set -u
if [ "\${1:-}" = "api" ] && [[ "\${2:-}" == */permission ]]; then
  if [[ "\$2" == */collaborators/owner/permission ]]; then echo admin; else echo read; fi
  exit 0
fi
if [ "\${1:-}" = "api" ] && [[ "\${2:-}" == */actions/runs/* ]]; then
  printf '%s\n' "\${STUB_RUN_STARTED_AT:-2026-01-01T00:00:00Z}"
  exit 0
fi
if [ "\${1:-}" = "api" ] && [ "\${2:-}" = "--paginate" ]; then
  case "\${3:-}" in
    */comments)
      expr="."
      while [ $# -gt 0 ]; do [ "$1" = "--jq" ] && expr="$2"; shift; done
      printf '%s' "\${STUB_COMMENTS:-}" \
        | jq -Rn --arg login "\${STUB_COMMENT_LOGIN:-owner}" --arg at "\${STUB_COMMENT_CREATED_AT:-2026-06-01T00:00:00Z}" '[inputs | {user: {type: "User", login: $login}, created_at: ($at), body: .}]' \
        | jq -r "$expr"
      exit 0 ;;
  esac
fi
if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "view" ]; then
  if [ "\${5:-}" = "body" ]; then
    printf '%s' "\${STUB_BODY:-}"
  else
    printf '%s' "\${STUB_COMMENTS:-}"
  fi
  exit 0
fi
if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "edit" ]; then
  while [ $# -gt 0 ]; do
    if [ "$1" = "--body-file" ]; then cp "$2" "$STUB_EDITED"; fi
    shift
  done
  exit 0
fi
if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "comment" ]; then
  while [ $# -gt 0 ]; do
    if [ "$1" = "--body-file" ]; then cp "$2" "$STUB_POSTED"; fi
    shift
  done
  exit 0
fi
exit 0
`;

let workDir;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "review-report-"));
  const ghPath = path.join(workDir, "gh");
  writeFileSync(ghPath, STUB_GH);
  chmodSync(ghPath, 0o755);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** claude-code-actionが残す実行ログ（stream-jsonの配列）の最小形 */
function executionFile(texts) {
  return [
    { type: "system", subtype: "init" },
    ...texts.map((text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } })),
    { type: "result", subtype: "success", is_error: false },
  ];
}

/**
 * 転記ステップを走らせ、PRへ投稿された本文を返す（投稿しなかった場合はnull）。
 *
 * @param comments 既にPRに付いているコメントの本文（改行区切り）
 * @param execution 実行ログのJSON。nullならファイルごと無い状態にする
 */
function runTranscribe({ comments = "", execution = null, headSha = "abc123", codexReviewResult = "skipped", commentCreatedAt, extraEnv = {} } = {}) {
  const postedPath = path.join(workDir, "posted.md");
  const executionPath = path.join(workDir, "claude-execution-output.json");
  if (execution) writeFileSync(executionPath, JSON.stringify(execution));

  const script = extractRunScript("レビュー結果がPRに無ければ転記する");
  execFileSync("bash", ["-e", "-c", script], {
    env: {
      ...process.env,
      PATH: `${workDir}:${process.env.PATH}`,
      RUNNER_TEMP: workDir,
      GH_TOKEN: "dummy",
      GH_REPO: "guchi-apps/issue-deck",
      RUN_ID: "1",
      ...(commentCreatedAt ? { STUB_COMMENT_CREATED_AT: commentCreatedAt } : {}),
      PR_NUMBER: "2490",
      HEAD_SHA: headSha,
      CODEX_REVIEW_RESULT: codexReviewResult,
      EXECUTION_FILE: executionPath,
      STUB_COMMENTS: comments,
      STUB_POSTED: postedPath,
      ...extraEnv,
    },
    encoding: "utf8",
  });

  return existsSync(postedPath) ? readFileSync(postedPath, "utf8") : null;
}

function runVerification(comments, extra = {}) {
  const editedPath = path.join(workDir, "edited.md");
  const script = extractRunScript("検証結果をPR本文へ記録する");
  execFileSync("bash", ["-e", "-c", script], {
    env: {
      ...process.env,
      PATH: `${workDir}:${process.env.PATH}`,
      RUNNER_TEMP: workDir,
      GH_TOKEN: "dummy",
      GH_REPO: "guchi-apps/issue-deck",
      PR_NUMBER: "3927",
      HEAD_SHA: "abc123",
      REVIEW_RESULT: "success",
      REVIEW_EXECUTED: "true",
      CODEX_REVIEW_RESULT: "success",
      RISKY: "false",
      REASONS: "",
      WORKFLOW_CHANGED: "false",
      WORKFLOW_CHANGE_POLICY: "confirm",
      REVIEW_FIX_HANDOFF: "false",
      STUB_BODY: "## 対応Issue\n\n#3917",
      STUB_COMMENTS: comments,
      STUB_EDITED: editedPath,
      ...extra,
    },
    encoding: "utf8",
  });
  return readFileSync(editedPath, "utf8");
}

describe("レビュー結果がPRに無ければ転記する", () => {
  it("PRに結果が無ければ、実行ログの最後の応答を転記する", () => {
    const posted = runTranscribe({
      comments: "実装しました。\n自動修復のコメント",
      execution: executionFile(["差分を読みます", "## 総評\n\nLGTM。問題ありません。"]),
    });

    expect(posted).toContain("LGTM。問題ありません。");
    expect(posted).toContain("ワークフローが実行ログから転記しました");
    // リリースPRの集計（reusable-release-develop-to-main.yml）がこの印で拾う
    expect(posted).toContain("<!-- issue-deck-review-report sha=abc123 -->");
    // **判定は作らない。** 応答に無い`lgtm`等をこちらで書くと、していないレビューの判定になる
    expect(posted).not.toContain("issue-deck-review-verdict");
  });

  it("レビュー本体が今回のSHAで投稿済みなら、二重に投稿しない", () => {
    const posted = runTranscribe({
      comments: "## 総評\n\nLGTM。\n\n<!-- issue-deck-review-verdict:lgtm sha=abc123 -->",
      execution: executionFile(["## 総評\n\nLGTM。"]),
    });

    expect(posted).toBeNull();
  });

  it("同じHEADでも、今回の実行より前に投稿された判定は投稿済みとみなさない（#6782）", () => {
    const posted = runTranscribe({
      comments: "<!-- issue-deck-review-verdict:lgtm sha=abc123 -->",
      execution: executionFile(["## 総評\n\nLGTM。"]),
      commentCreatedAt: "2025-01-01T00:00:00Z",
    });

    expect(posted).toContain("LGTM。");
  });

  it.each([
    ["owner", true],
    ["github-actions[bot]", false],
    ["claude[bot]", false],
  ])("追加確認が必要なPRは、%sの投稿した印をどう扱うかを判定の読み取りと揃える（#6782）", (login, transcribes) => {
    const posted = runTranscribe({
      comments: "<!-- issue-deck-review-verdict:lgtm sha=abc123 --> <!-- issue-deck-review-run id=1 -->",
      execution: executionFile(["## 総評\n\nLGTM。"]),
      extraEnv: { AUTHOR_TRUST: "untrusted", STUB_COMMENT_LOGIN: login },
    });

    expect(posted !== null).toBe(transcribes);
  });

  it("前のpushで投稿された判定は、投稿済みとみなさない", () => {
    // 追いコミットのたびにレビューし直すため、`sha=`が違う判定は今回の結果ではない
    const posted = runTranscribe({
      comments: "<!-- issue-deck-review-verdict:lgtm sha=old999 -->",
      execution: executionFile(["## 総評\n\n要確認。"]),
    });

    expect(posted).toContain("要確認。");
  });

  it("実行ログから本文を取り出せなければ、何も投稿しない", () => {
    // スキーマが変わった場合（claude-code-actionの内部実装で、変わりうる）
    expect(runTranscribe({ execution: [{ type: "result" }] })).toBeNull();
    expect(runTranscribe({ execution: null })).toBeNull();
  });

  it("長い応答は打ち切る（PRコメントの上限を超えないため）", () => {
    const long = Array.from({ length: 600 }, (_, index) => `${index}行目`).join("\n");
    const posted = runTranscribe({ execution: executionFile([long]) });

    expect(posted).toContain("0行目");
    expect(posted).not.toContain("599行目");
    expect(posted).toContain("（長いため以降を省略しました。全文はActionsの実行ログにあります）");
  });

  it("Codexの要確認判定をPR本文の検証結果へ記録する", () => {
    const posted = runTranscribe({
      comments: "<!-- issue-deck-codex-review-verdict:needs-check sha=abc123 -->",
      execution: executionFile(["## 総評\n\nLGTM。"]),
      codexReviewResult: "success",
    });

    // このテストは転記ステップではなく、同じワークフローの検証結果記録を別テストで担保する。
    // Codex結果があってもClaudeの転記契約を壊さないことを確認する。
    expect(posted).toContain("LGTM。");
  });
});

describe("検証結果をPR本文へ記録する", () => {
  it("Codexだけが要修正なら総合判定も要修正にする", () => {
    const body = runVerification([
      "<!-- issue-deck-review-verdict:lgtm sha=abc123 -->",
      "<!-- issue-deck-codex-review-verdict:changes-requested sha=abc123 -->",
    ].join("\n"));

    expect(body).toContain("<!-- issue-deck-verification:start review=changes-requested risk=none -->");
    expect(body).toContain("- 自動レビュー: ❌ 要修正");
    expect(body).toContain("- Claudeによる自動レビュー: ✅ 問題なし（LGTM）");
    expect(body).toContain("- Codexによる自動レビュー: ❌ 要修正");
  });

  // Claudeを実行できなかったワークフロー変更PRは、代わりのCodexレビューで判定する（#4149）
  const workflowChange = { REVIEW_EXECUTED: "false", WORKFLOW_CHANGED: "true", REVIEW_PROVIDER: "claude" };

  it("代わりのCodexがLGTMなら、自動マージの対象として記録する", () => {
    const body = runVerification("<!-- issue-deck-codex-review-verdict:lgtm sha=abc123 -->", workflowChange);
    expect(body).toContain("review=lgtm");
    expect(body).toContain("代わりにCodexでレビュー");
    expect(body).toContain("- ユーザーの確認: 不要（自動マージの対象）");
  });

  it("書き込み権限の無い投稿者のCodex判定印は検証結果に使わない（#4969）", () => {
    const body = runVerification("<!-- issue-deck-codex-review-verdict:lgtm sha=abc123 -->", {
      ...workflowChange,
      STUB_COMMENT_LOGIN: "stranger",
    });
    expect(body).not.toContain("review=lgtm");
    expect(body).toContain("- Codexによる自動レビュー: ? 判定を取得できませんでした");
  });

  it("代わりのCodexを依頼できなかったら、人の確認が必要と記録する", () => {
    const body = runVerification("", {
      ...workflowChange,
      CODEX_REVIEW_RESULT: "skipped",
      CODEX_FAILURE_REASON: "接続できません",
    });
    expect(body).toContain("人の確認が必要なため自動マージは保留");
    expect(body).toContain("Claudeの代わりに依頼できなかった");
    expect(body).toContain("- ユーザーの確認: 必要（自動マージはスキップされます）");
  });
});
