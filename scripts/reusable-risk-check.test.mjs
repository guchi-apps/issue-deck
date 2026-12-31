// `.github/workflows/reusable-claude-review-develop.yml`の
// 「パスパターンによる機械的リスク判定とレビュー実行ゲート判定」ステップを、
// gitとGitHub CLIをスタブに差し替えて直接実行する（#2775）。
//
// このステップの出力`risky`が、そのままdevelop向けPRを自動マージするかどうかを決める
// （`auto-merge`ジョブが`00.check-user`を付けるか、`gh pr merge --auto`を打つか）。
// **緩めすぎても厳しすぎても赤くならない**——ワークフローは成功し、違いはマージが
// 止まるか止まらないかにしか出ないため、境界をここで固定しておく。
//
// 特に確かめたいのは`merge-policy: relaxed`（#2775）で、
//   - 変更カテゴリ（DBマイグレーション・ワークフロー・.env・認証・依存のメジャー更新）では止めない
//   - それでもレビューは実行する（止めるのをやめただけで、省いていない）
//   - `.shared-context/`の混入とIssueのラベルは緩和の対象外で、従来どおり止める
// の3点。

import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowPath = path.join(repoRoot, ".github/workflows/reusable-claude-review-develop.yml");
const workflowYaml = readFileSync(workflowPath, "utf8");

/** ステップ名から`run: |`の本文を取り出す（`reusable-review-report.test.mjs`と同じ最小実装） */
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
  return body.join("\n");
}

// 判定に使うのは`git diff --name-only`（変更ファイル一覧）と`git diff --numstat`（差分規模）だけ。
// `git show origin/<ref>:package.json`は比較元の取得で、スタブでは常に失敗させる
// （package.jsonを触らないケースではそもそも呼ばれない）。
const STUB_GIT = `#!/usr/bin/env bash
set -u
if [ "\${1:-}" = "-c" ]; then shift 2; fi
if [ "\${2:-}" = "--no-renames" ]; then set -- "$1" "$3"; fi
if [ "\${1:-}" = "diff" ] && [ "\${2:-}" = "--name-only" ]; then
  printf '%s\\n' "\${STUB_CHANGED_FILES:-}"
  exit 0
fi
if [ "\${1:-}" = "diff" ] && [ "\${2:-}" = "--numstat" ]; then
  printf '%s\\n' "\${STUB_NUMSTAT:-}"
  exit 0
fi
exit 1
`;

// `gh issue view <番号> --json labels --jq '.labels[].name'`だけを使う。
const STUB_GH = `#!/usr/bin/env bash
set -u
printf '%s\\n' "\${STUB_LABELS:-}"
exit 0
`;

let workDir;

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "risk-check-"));
  for (const [name, body] of [
    ["git", STUB_GIT],
    ["gh", STUB_GH],
  ]) {
    const file = path.join(workDir, name);
    writeFileSync(file, body);
    chmodSync(file, 0o755);
  }
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/**
 * 判定ステップを走らせ、`$GITHUB_OUTPUT`へ書かれた値を返す。
 *
 * @param changedFiles 変更ファイル一覧（改行区切り）
 * @param labels 対応Issueに付いているラベル（改行区切り）
 * @param mergePolicy `merge-policy`入力の値。ここでの既定はstrictだが、これは
 *   「従来どおりの側を明示しなくても書けるように」という**このヘルパーの都合**である。
 *   ワークフローが宣言している入力の既定はrelaxed（#2790。下の「宣言された既定」のテスト）
 */
function runRiskCheck({
  changedFiles = "src/app/page.tsx",
  numstat = null,
  labels = "",
  mergePolicy = "strict",
  issueNumber = "2775",
  authorTrust = "trusted",
} = {}) {
  const outputPath = path.join(workDir, "github-output");
  const summaryPath = path.join(workDir, "step-summary");
  writeFileSync(outputPath, "");
  writeFileSync(summaryPath, "");

  const script = extractRunScript("パスパターンによる機械的リスク判定とレビュー実行ゲート判定");
  const stdout = execFileSync("bash", ["-c", script], {
    env: {
      ...process.env,
      PATH: `${workDir}:${process.env.PATH}`,
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
      GITHUB_RUN_ID: "1",
      GH_TOKEN: "dummy",
      ISSUE_NUMBER: issueNumber,
      BASE_REF: "develop",
      REVIEW_FILE_THRESHOLD: "10",
      REVIEW_LINE_THRESHOLD: "500",
      RISK_PATHS: "",
      DEPENDENCY_CHECK: "major",
      LOCK_FILES: "pnpm-lock.yaml package-lock.json",
      MERGE_POLICY: mergePolicy,
      AUTHOR_TRUST: authorTrust,
      STUB_CHANGED_FILES: changedFiles,
      // 既定は「1ファイル・2行」。閾値には遠く、レビュー実行の要否を汚さない
      STUB_NUMSTAT: numstat ?? changedFiles.split("\n").map((f) => `1\t1\t${f}`).join("\n"),
      STUB_LABELS: labels,
    },
    encoding: "utf8",
  });

  const output = readFileSync(outputPath, "utf8");
  const single = (key) => output.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1] ?? null;
  const reasons = output.match(/^reasons<<[^\n]*\n([\s\S]*?)\n[A-Z_0-9]+\n/m)?.[1] ?? "";

  return {
    risky: single("risky"),
    needsReview: single("needs-review"),
    reasons,
    stdout,
    summary: readFileSync(summaryPath, "utf8"),
  };
}

describe("merge-policy: strict（既定・従来どおり）", () => {
  it("DBマイグレーションの変更はマージを止める", () => {
    const result = runRiskCheck({ changedFiles: "prisma/migrations/20260101_x/migration.sql" });

    expect(result.risky).toBe("true");
    expect(result.reasons).toContain("DBマイグレーションの変更");
    expect(result.needsReview).toBe("true");
  });

  it("ワークフローの変更もマージを止める", () => {
    const result = runRiskCheck({ changedFiles: ".github/workflows/ci.yml" });

    expect(result.risky).toBe("true");
    expect(result.reasons).toContain("GitHub Actionsワークフローの変更");
  });
});

describe("merge-policy: relaxed（#2775）", () => {
  it("DBマイグレーション・ワークフロー・.env・認証の変更ではマージを止めない", () => {
    const result = runRiskCheck({
      mergePolicy: "relaxed",
      changedFiles: [
        "prisma/migrations/20260101_x/migration.sql",
        ".github/workflows/ci.yml",
        ".env.example",
        "src/lib/auth/session.ts",
      ].join("\n"),
    });

    expect(result.risky).toBe("false");
    // 理由はauto-mergeジョブが投稿するコメントの本文になる。止めないのだから空でなければならない
    expect(result.reasons).toBe("");
  });

  it("止めないだけで、レビューは従来どおり実行する", () => {
    const result = runRiskCheck({
      mergePolicy: "relaxed",
      changedFiles: "prisma/migrations/20260101_x/migration.sql",
    });

    expect(result.needsReview).toBe("true");
    expect(result.stdout).toContain("merge-policy: relaxed");
  });

  it("`.shared-context/`の混入は緩和の対象外で、従来どおり止める", () => {
    const result = runRiskCheck({
      mergePolicy: "relaxed",
      changedFiles: ".shared-context/CLAUDE.md",
    });

    expect(result.risky).toBe("true");
    expect(result.reasons).toContain(".shared-context");
  });

  it("どのカテゴリにも当たらない小さな差分は、従来どおりレビューもスキップする", () => {
    const result = runRiskCheck({ mergePolicy: "relaxed", changedFiles: "src/app/page.tsx" });

    expect(result.risky).toBe("false");
    expect(result.needsReview).toBe("false");
  });
});

describe("merge-policy の既定（#2790）", () => {
  // 既定の反転は、**参照タグを上げた全リポジトリの自動マージの挙動をまとめて変える**。
  // それでいてワークフローは赤くならないため、宣言そのものをここで固定しておく。
  it("入力の宣言された既定はrelaxed", () => {
    const declaration = workflowYaml.match(/^ {6}merge-policy:\n([\s\S]*?)^ {6}\S/m)?.[1] ?? "";

    expect(declaration).toMatch(/^ {8}default: relaxed$/m);
  });

  it("フォールバックはstrictのまま（env:の渡し忘れ・空文字への安全弁）", () => {
    // 入力の既定（relaxed）とは役割が違う。ここが緩むと、MERGE_POLICYを渡し忘れた
    // 改修が「黙って緩い側」で走り出す。
    const script = extractRunScript("パスパターンによる機械的リスク判定とレビュー実行ゲート判定");

    expect(script).toContain('MERGE_POLICY="${MERGE_POLICY:-strict}"');
  });
});

describe("merge-policy の値の検証", () => {
  it("strict・relaxed 以外を渡すとジョブを失敗させる", () => {
    expect(() => runRiskCheck({ mergePolicy: "loose" })).toThrow();
  });

  it("未指定（空文字）はstrictとして扱う", () => {
    const result = runRiskCheck({
      mergePolicy: "",
      changedFiles: "prisma/migrations/20260101_x/migration.sql",
    });

    expect(result.risky).toBe("true");
  });
});

describe("追加確認が必要なモデルのPR（#6782）", () => {
  it("relaxedでも、認証・DB・依存・Actions・指示ファイルに触れれば止める", () => {
    for (const changedFiles of [
      "src/lib/auth/session.ts",
      "src/proxy.ts",
      "prisma/schema.prisma",
      "package.json",
      "pnpm-lock.yaml",
      ".github/prompts/review-develop.md",
      "scripts/run-issue-session.sh",
      ".env.example",
      "src/lib/billing.ts",
      "CLAUDE.md",
    ]) {
      const result = runRiskCheck({ mergePolicy: "relaxed", authorTrust: "untrusted", changedFiles });
      expect(result.risky, changedFiles).toBe("true");
    }
  });

  it("小さな画面の変更は止めないが、必ずレビューする", () => {
    const result = runRiskCheck({ mergePolicy: "relaxed", authorTrust: "untrusted" });
    expect(result.risky).toBe("false");
    expect(result.needsReview).toBe("true");
  });

  it("実装モデルを確認できなければ止める", () => {
    expect(runRiskCheck({ mergePolicy: "relaxed", authorTrust: "unknown" }).risky).toBe("true");
  });

  it("信頼するモデルのPRは従来どおり", () => {
    const result = runRiskCheck({ mergePolicy: "relaxed", changedFiles: "scripts/run-issue-session.sh" });
    expect(result.risky).toBe("false");
    expect(result.needsReview).toBe("false");
  });
});
